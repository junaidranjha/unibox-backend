import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { MessageStatus, MessageType, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { QUEUE_NAMES, type WebhookJobData } from 'src/queues/queue.constants';
import type { MetaInboundMessage, MetaWebhookPayload } from 'src/whatsapp/whatsapp.types';

@Processor(QUEUE_NAMES.WEBHOOK)
export class WebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhookProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly assignments: AssignmentsService,
    private readonly realtime: RealtimeGateway,
  ) {
    super();
  }

  async process(job: Job<WebhookJobData>): Promise<void> {
    const payload = job.data.payload as MetaWebhookPayload;
    if (payload.object !== 'whatsapp_business_account') {
      this.logger.warn(`Unknown webhook object: ${(payload as { object?: string }).object}`);
      return;
    }

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const { value } = change;
        const phoneNumberId = value.metadata?.phone_number_id;
        if (!phoneNumberId) continue;

        const number = await this.prisma.whatsAppNumber.findUnique({
          where: { phoneNumberId },
        });
        if (!number) {
          this.logger.warn(`Received message for unknown phone_number_id=${phoneNumberId}`);
          continue;
        }

        for (const msg of value.messages ?? []) {
          await this.handleInbound(number.organizationId, number.id, value.contacts, msg);
        }
        for (const status of value.statuses ?? []) {
          const mapped = statusMap[status.status];
          if (!mapped) continue;
          const updated = await this.conversations.updateMessageStatus(status.id, mapped);
          if (updated) {
            this.realtime.emitMessageUpdated(number.organizationId, number.id, {
              conversationId: updated.conversationId,
              message: this.conversations.messageToDto(updated),
            });
          }
        }
      }
    }
  }

  private async handleInbound(
    organizationId: string,
    whatsappNumberId: string,
    contacts: MetaWebhookPayload['entry'][number]['changes'][number]['value']['contacts'],
    msg: MetaInboundMessage,
  ): Promise<void> {
    const profileName = contacts?.find((c) => c.wa_id === msg.from)?.profile.name;

    const { conversation, contact, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId: msg.from,
      profileName,
    });

    const { type, text, mediaUrl } = extractContent(msg);
    const message = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId,
      waMessageId: msg.id,
      type,
      text,
      mediaUrl,
      metadata: msg as unknown as Prisma.InputJsonValue,
    });

    // Round-robin auto-assign on first message of a brand new conversation.
    if (created) {
      const userId = await this.assignments.pickRoundRobin(organizationId, whatsappNumberId);
      if (userId) {
        await this.prisma.conversationAssignment.create({
          data: { organizationId, conversationId: conversation.id, userId },
        });
      }
    }

    const convFull = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    const convDto = this.conversations.toDto(convFull, contact, convFull.assignment);

    if (created) {
      this.realtime.emitConversationCreated(organizationId, convDto);
    } else {
      this.realtime.emitConversationUpdated(organizationId, whatsappNumberId, convDto);
    }
    this.realtime.emitMessageCreated(organizationId, whatsappNumberId, {
      conversationId: conversation.id,
      message: this.conversations.messageToDto(message),
    });
  }
}

const statusMap: Record<string, MessageStatus> = {
  sent: MessageStatus.SENT,
  delivered: MessageStatus.DELIVERED,
  read: MessageStatus.READ,
  failed: MessageStatus.FAILED,
};

function extractContent(msg: MetaInboundMessage): {
  type: MessageType;
  text?: string;
  mediaUrl?: string;
} {
  switch (msg.type) {
    case 'text':
      return { type: MessageType.TEXT, text: msg.text?.body };
    case 'image':
      return { type: MessageType.IMAGE, text: msg.image?.caption };
    case 'video':
      return { type: MessageType.VIDEO, text: msg.video?.caption };
    case 'audio':
      return { type: MessageType.AUDIO };
    case 'document':
      return { type: MessageType.DOCUMENT, text: msg.document?.filename };
    case 'location':
      return { type: MessageType.LOCATION, text: msg.location?.name ?? msg.location?.address };
    default:
      return { type: MessageType.SYSTEM };
  }
}
