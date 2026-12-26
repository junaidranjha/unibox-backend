import { Processor } from '@nestjs/bullmq';
import { WhatsAppProvider } from '@prisma/client';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES, type WebhookEventData } from 'src/queues/queue.constants';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { cloudChanges, cloudProviders } from './cloud-events';
import { SavedEventWorker, type Rest } from './saved-event.worker';
import { WebhookInboxService } from './webhook-inbox.service';

/** Long enough for Meta to have finished what its event announced. */
const ASK_AGAIN_MS = 10 * 60_000;

/**
 * Events that say the link to a phone app changed, or that WhatsApp blocked an account. Meta has to be asked
 * about most of them, which can take 20 seconds, so they never share a queue with messages.
 */
@Processor(QUEUE_NAMES.ACCOUNT)
export class AccountProcessor extends SavedEventWorker {
  constructor(
    protected readonly prisma: PrismaService,
    private readonly phoneApp: PhoneAppService,
    private readonly blocks: NumberBlocksService,
    protected readonly inbox: WebhookInboxService,
    private readonly approved: ApprovedSyncService,
  ) {
    super();
  }

  protected async handle(event: WebhookEventData): Promise<Rest | void> {
    if (event.kind === 'unofficial' || !cloudProviders(event.source).includes(WhatsAppProvider.META)) return;
    let isSettled = true;
    for (const { field, value, entryId, time } of cloudChanges(event.payload) ?? []) {
      await this.approved.handleEvent(field, entryId, time, value);
      if (field !== 'account_update') continue;
      await this.blocks.handleAccountEvent(entryId, time, value);
      isSettled = (await this.phoneApp.handleAccountEvent(entryId, time, value)) && isSettled;
    }
    return isSettled ? {} : { onceMoreInMs: ASK_AGAIN_MS };
  }
}
