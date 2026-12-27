import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES, type MediaJobData } from 'src/queues/queue.constants';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';

/**
 * Downloads photos, voice notes and documents that customers send. A separate queue, so a slow or
 * failing download never delays messages. A failed download is retried by the queue. Files are held in
 * memory (up to 100 MB each), so more at a time needs a bigger server.
 */
@Processor(QUEUE_NAMES.MEDIA, { concurrency: 2 })
export class MediaProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly storage: MediaStorageService,
    private readonly whatsapp: WhatsAppService,
    private readonly realtime: RealtimeGateway,
    private readonly credentials: CredentialsService,
  ) {
    super();
  }

  async process({ data }: Job<MediaJobData>): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: data.messageId },
      select: {
        mediaUrl: true,
        conversationId: true,
        organizationId: true,
        conversation: { select: { whatsappNumber: true } },
      },
    });
    if (!message || message.mediaUrl) return; // deleted meanwhile, or already done
    const { conversationId, organizationId } = message;
    const number = message.conversation.whatsappNumber;

    const file = await this.whatsapp.downloadMedia({
      provider: number.provider,
      phoneNumberId: number.phoneNumberId,
      accessToken: this.credentials.decrypt(number.accessToken),
      mediaId: data.mediaId,
      chatId: data.chatId,
    });
    const mediaUrl = await this.storage.save(conversationId, file.data, file.mimeType);
    const updated = await this.conversations.attachMedia(data.messageId, mediaUrl);
    if (!updated) {
      await this.storage.remove(mediaUrl);
      return;
    }
    this.realtime.emitMessageUpdated(organizationId, number.id, {
      conversationId,
      message: await this.conversations.messageToDto(updated),
    });
  }
}
