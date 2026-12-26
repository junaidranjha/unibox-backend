import { Global, Module } from '@nestjs/common';
import { AlertMailer } from './alert-mailer';
import { MailService } from './mail.service';

@Global()
@Module({ providers: [MailService, AlertMailer], exports: [MailService, AlertMailer] })
export class MailModule {}
