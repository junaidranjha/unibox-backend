import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { mailProblem } from 'src/mail/mail.service';
import { QUEUE_NAMES, type MailJobData } from 'src/queues/queue.constants';
import { PasswordResetService } from './password-reset.service';

@Processor(QUEUE_NAMES.MAIL)
export class PasswordResetProcessor extends WorkerHost {
  private readonly logger = new Logger(PasswordResetProcessor.name);

  constructor(private readonly resets: PasswordResetService) {
    super();
  }

  async process({ data }: Job<MailJobData>): Promise<void> {
    if (data.kind === 'password-reset') await this.resets.sendLink(data.email);
    else await this.resets.sendChanged(data.email);
  }

  /** The person was told to check their email, so this line is the only sign that nothing came. */
  @OnWorkerEvent('failed')
  onFailed(job: Job<MailJobData> | undefined, err: Error): void {
    const tries = job ? ` (try ${job.attemptsMade} of ${job.opts.attempts ?? 1})` : '';
    this.logger.error(`Mail "${job?.data.kind}" not sent${tries}: ${mailProblem(err)}`);
  }
}
