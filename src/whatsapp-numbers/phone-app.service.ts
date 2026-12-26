import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnlinkReason, WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { APP_NAME } from 'src/common/brand';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import { MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { MetaPhone, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';
import { Cause, DOUBTED } from './number-outages';
import { PhoneImportService } from './phone-import.service';
import { isTypedIn, WhatsAppNumbersService } from './whatsapp-numbers.service';

/** Switched on, and with the Meta app it needs. */
export const coexistenceWorks = (config: ConfigService<Env, true>): boolean =>
  config.get('COEXISTENCE_ENABLED', { infer: true }) &&
  !!config.get('META_APP_ID', { infer: true }) &&
  !!config.get('META_APP_SECRET', { infer: true });

/** Meta's reasons, https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update */
const REASONS: Record<string, UnlinkReason> = {
  ACCOUNT_DISCONNECTED: UnlinkReason.PHONE_APP,
  BUSINESS_DOWNGRADE: UnlinkReason.PERSONAL_APP,
  CHANGE_NUMBER: UnlinkReason.NUMBER_CHANGED,
  COMPANION_INACTIVITY: UnlinkReason.LINK_UNUSED,
  PRIMARY_INACTIVITY: UnlinkReason.PHONE_UNUSED,
  USER_RE_REGISTERED: UnlinkReason.REREGISTERED,
};

/**
 * Numbers that stay in the WhatsApp Business app on a phone and are used here at the same time. Meta calls
 * this Coexistence:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
 *
 * Such a number is never registered or deregistered through the API: either would break the phone app.
 */
@Injectable()
export class PhoneAppService {
  private readonly logger = new Logger(PhoneAppService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly imports: PhoneImportService,
    private readonly whatsapp: WhatsAppService,
    private readonly credentials: CredentialsService,
  ) {}

  /**
   * Finish Embedded Signup. The browser only says which account and perhaps which number was chosen; the
   * customer's own token has to confirm both with Meta before anything else happens. The number is saved
   * before Meta may send its events: should anything fail in between, it stays in the list to connect
   * again, instead of messages arriving for a number nobody knows.
   */
  async connect(params: {
    organizationId: string;
    userId: string;
    code: string;
    wabaId: string;
    phoneNumberId?: string;
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();
    const { organizationId, wabaId } = params;
    const accessToken = await this.exchangeCode(params.code);
    const phone = await this.findPhone(wabaId, params.phoneNumberId, accessToken);
    const before = await this.findExisting(organizationId, phone);

    const ids = { phoneNumberId: phone.id, wabaId, displayPhone: phone.displayPhone, accessToken };
    const { id } = before
      ? await this.numbers.startLinkAgain(organizationId, before.id, ids, params.userId)
      : await this.numbers.create(organizationId, {
          ...ids,
          displayName: phone.verifiedName || phone.displayPhone,
          onPhoneApp: true,
          isConnected: false,
        });
    const since = new Date();
    try {
      await this.subscribe(wabaId, accessToken);
    } catch (err) {
      const number = await this.numbers.getEntity(organizationId, id);
      await this.numbers.cancelLink(organizationId, id, before);
      // Without an answer Meta may have started all the same.
      if (!(err instanceof BadRequestException) && !before?.isConnected) void this.stopEvents(number);
      throw err;
    }
    const number = await this.numbers.finishLink(organizationId, id, since);
    // In the background. When it fails, the import service tries again by itself.
    this.imports
      .ask(id)
      .catch((err: Error) => this.logger.error(`Import of number ${id} not started: ${err.message}`));
    if (before && before.wabaId !== wabaId) void this.stopEvents(before); // Meta moved it to another account
    return number;
  }

  /**
   * Use the saved access again, after somebody disconnected the number here. False when Meta no longer
   * accepts it, because the customer or Meta ended the link: then only a new signup helps. Always
   * subscribes, also when the number counts as connected, so that true means that messages arrive.
   */
  async reconnect(organizationId: string, id: string): Promise<boolean> {
    this.assertEnabled();
    const number = await this.numbers.getEntity(organizationId, id);
    if (!number.isConnected && number.unlinkReason !== UnlinkReason.HERE) return false;
    if (!(await this.stillLinked(number))) return false;
    try {
      await this.whatsapp.subscribeToMeta(number.wabaId!, this.credentials.decrypt(number.accessToken));
    } catch (err) {
      if (err instanceof MetaRefusedError) return false;
      throw err;
    }
    if (number.isConnected) {
      // Meta accepts the saved access again, or somebody tries to repair a number that failed a test.
      const change = { kind: 'back', at: new Date(), fetching: false } as const;
      await this.numbers.recordChange(number, change, [Cause.ACCESS, ...DOUBTED]);
      return true;
    }
    await this.numbers.setLink(number, true, new Date());
    this.resumeImport(number);
    return true;
  }

  /** Stop using the number here. The phone keeps working, and the chats so far stay. */
  async disconnect(organizationId: string, id: string): Promise<WhatsAppNumberDto> {
    const number = await this.numbers.getEntity(organizationId, id);
    const updated = await this.markDisconnected(number);
    await this.stopEvents(number);
    return updated;
  }

  /**
   * First here, then at Meta: from this moment new messages are not kept, whatever Meta answers (see
   * isUnwanted), and a number that gets nothing any more never looks connected.
   */
  private markDisconnected(number: WhatsAppNumber): Promise<WhatsAppNumberDto> {
    return this.numbers.setLink(number, false, new Date(), UnlinkReason.HERE);
  }

  /**
   * What Meta answers never blocks the deletion. Should the deletion itself fail, the number is still
   * there as disconnected here, to connect or delete again.
   */
  async stopBeforeDelete(organizationId: string, id: string): Promise<void> {
    const number = await this.numbers.getEntity(organizationId, id);
    if (!number.onPhoneApp) return;
    if (number.isConnected) await this.markDisconnected(number);
    await this.stopEvents(number);
  }

  /**
   * After deleting numbers: Meta must stop sending us the messages of accounts added with Meta details.
   * (Numbers next to the phone app were stopped before.) Only now, because until the rows are gone, two
   * people who delete the last two numbers of an account would each find the other one still in use.
   *
   * The deletion is done, so this never throws. When Meta refuses or does not answer, that is logged and
   * not tried again, because the access tokens were deleted too. Messages that still come are for a number
   * nobody has, and are not kept.
   */
  async stopAfterDelete(deleted: WhatsAppNumber[]): Promise<void> {
    const accounts = new Set(deleted.filter(isTypedIn).map((n) => n.wabaId));
    await Promise.all(
      [...accounts].map(async (wabaId) => {
        if (!wabaId) return;
        try {
          if (await this.isNeeded(wabaId)) return;
          const problem = await this.unsubscribe(wabaId, deleted.filter((n) => n.wabaId === wabaId));
          if (problem) this.logger.warn(`Events of account ${wabaId} not stopped at Meta after deleting it: ${problem}`);
        } catch (err) {
          this.logger.error(`Events of account ${wabaId} not stopped at Meta: ${(err as Error).message}`);
        }
      }),
    );
  }

  /**
   * End our own app's subscription to an account, and never another app's, which would cut the customer's
   * other system off. Returns why that did not work. Another token only helps when Meta refuses one, not
   * when it does not answer.
   */
  private async unsubscribe(wabaId: string, numbers: WhatsAppNumber[]): Promise<string | null> {
    let problem = 'no access token';
    for (const number of numbers) {
      try {
        const token = this.credentials.decrypt(number.accessToken);
        const isOurs = await this.whatsapp.isSubscribedAtMeta(wabaId, token);
        if (isOurs === false) return null;
        if (isOurs && (await this.whatsapp.isOwnMetaToken(token))) {
          await this.endSubscription(wabaId, token);
          return null;
        }
        problem = isOurs ? "the access token is another app's" : 'META_APP_ID or META_APP_SECRET is not set';
      } catch (err) {
        problem = (err as Error).message;
        if (err instanceof ServiceUnavailableException) break;
      }
    }
    return problem;
  }

  /**
   * Somebody can add or connect a number of this account while Meta is asked, and get no messages then. So
   * look again after each answer. Throws only when Meta did not end the subscription.
   */
  private async endSubscription(wabaId: string, token: string, leaving: string[] = []): Promise<void> {
    await this.whatsapp.unsubscribeFromMeta(wabaId, token);
    if (!(await this.isNeeded(wabaId, leaving))) return;
    try {
      await this.whatsapp.subscribeToMeta(wabaId, token);
    } catch (err) {
      this.logger.error(
        `Account ${wabaId} has a new number, but its events could not be started again: ${(err as Error).message}`,
      );
      await this.numbers.markEventsStopped(wabaId);
      return;
    }
    if (!(await this.isNeeded(wabaId, leaving))) await this.whatsapp.unsubscribeFromMeta(wabaId, token);
  }

  /** The same as stopBeforeDelete for a workspace that is deleted with all its numbers. */
  async stopAllBeforeDelete(organizationId: string): Promise<void> {
    const numbers = await this.prisma.whatsAppNumber.findMany({ where: { organizationId, onPhoneApp: true } });
    for (const number of numbers) if (number.isConnected) await this.markDisconnected(number);
    const leaving = numbers.map((n) => n.id);
    const perAccount = new Map(numbers.map((n) => [n.wabaId, n]));
    await Promise.all([...perAccount.values()].map((n) => this.stopEvents(n, leaving)));
  }

  /** Someone disconnected the number here, so what happens on the phone since then is not ours to keep. */
  isUnwanted(number: WhatsAppNumber, unixSeconds: number): boolean {
    return (
      number.onPhoneApp &&
      number.unlinkReason === UnlinkReason.HERE &&
      !!number.linkChangedAt &&
      unixSeconds * 1000 > number.linkChangedAt.getTime()
    );
  }

  /**
   * An `account_update` event: the customer or Meta ended the link, or the phone was set up again. The
   * event names an account, never a number. `entryId` is that account for some events, and our own
   * business for others. Returns false when Meta says that a number is still linked: worth asking again
   * a little later.
   */
  async handleAccountEvent(
    entryId: string | undefined,
    unixSeconds: number | undefined,
    value: MetaWebhookValue,
  ): Promise<boolean> {
    const wabaId = value.waba_info?.waba_id ?? entryId;
    if (!wabaId || typeof wabaId !== 'string') return true;
    const reason = REASONS[value.disconnection_info?.reason ?? ''];
    switch (value.event) {
      case 'PARTNER_REMOVED':
        return this.unlink(wabaId, unixSeconds, reason ?? UnlinkReason.META);
      case 'ACCOUNT_DELETED':
        return this.unlink(wabaId, unixSeconds, UnlinkReason.META);
      case 'PARTNER_APP_UNINSTALLED':
        if (value.waba_info?.partner_app_id !== this.config.get('META_APP_ID', { infer: true })) return true;
        return this.unlink(wabaId, unixSeconds, UnlinkReason.META);
      case 'ACCOUNT_OFFBOARDED':
        return this.unlink(wabaId, unixSeconds, reason ?? UnlinkReason.REREGISTERED);
      case 'ACCOUNT_RECONNECTED':
        return this.relink(wabaId, unixSeconds);
      default:
        return true;
    }
  }

  private async unlink(wabaId: string, unixSeconds: number | undefined, reason: UnlinkReason): Promise<boolean> {
    const at = eventTime(unixSeconds);
    let isSettled = true;
    for (const number of await this.phoneAppNumbers(wabaId, true)) {
      if (isOutdated(number, at)) continue; // from before it was connected again
      // The account can hold several numbers, also ones we do not know, and the event does not say which.
      if (await this.stillLinked(number)) {
        isSettled = false;
        continue;
      }
      if (await this.numbers.setLinkIfUnchanged(number, false, at, reason)) {
        this.logger.log(`Number ${number.id} unlinked: ${reason}`);
      } else isSettled = false;
    }
    return isSettled;
  }

  /** Meta says it restored the link by itself. Believe it only when the saved access works again. */
  private async relink(wabaId: string, unixSeconds: number | undefined): Promise<boolean> {
    const at = eventTime(unixSeconds);
    for (const number of await this.phoneAppNumbers(wabaId, false)) {
      // Without a reason it is still being connected here.
      if (!number.unlinkReason || number.unlinkReason === UnlinkReason.HERE || isOutdated(number, at)) continue;
      if (!(await this.stillLinked(number))) continue;
      if (await this.numbers.setLinkIfUnchanged(number, true, at)) this.resumeImport(number);
    }
    return true;
  }

  private resumeImport(number: WhatsAppNumber): void {
    this.imports
      .resume(number)
      .catch((err: Error) => this.logger.error(`Import of number ${number.id} not resumed: ${err.message}`));
  }

  private phoneAppNumbers(wabaId: string, isConnected: boolean): Promise<WhatsAppNumber[]> {
    return this.prisma.whatsAppNumber.findMany({
      where: { wabaId, provider: WhatsAppProvider.META, onPhoneApp: true, isConnected },
    });
  }

  /** Throws when Meta gives no answer, so an event is tried again. */
  private async stillLinked(number: WhatsAppNumber): Promise<boolean> {
    try {
      const token = this.credentials.decrypt(number.accessToken);
      return await this.whatsapp.worksNextToPhoneApp(number.phoneNumberId, token);
    } catch (err) {
      if (err instanceof MetaRefusedError) return false;
      throw err;
    }
  }

  /**
   * Meta sends events per account, not per number. Numbers of all workspaces count. One that is `leaving`
   * counts only when somebody connected it again.
   */
  private async isNeeded(wabaId: string, leaving: string[] = []): Promise<boolean> {
    const others = await this.prisma.whatsAppNumber.count({
      where: {
        wabaId,
        provider: WhatsAppProvider.META,
        OR: [
          { isConnected: true },
          { onPhoneApp: true, unlinkReason: null, id: { notIn: leaving } }, // connecting now
          { onPhoneApp: false }, // its messages count, also while it is not connected
        ],
      },
    });
    return others > 0;
  }

  /** Unless another number needs the events. */
  private async stopEvents(number: WhatsAppNumber, leaving = [number.id]): Promise<void> {
    if (!number.wabaId) return;
    try {
      if (await this.isNeeded(number.wabaId, leaving)) return;
      await this.endSubscription(number.wabaId, this.credentials.decrypt(number.accessToken), leaving);
    } catch (err) {
      this.logger.warn(`Events of number ${number.id} not stopped at Meta: ${(err as Error).message}`);
    }
  }

  // ---------- connecting ----------

  private assertEnabled(): void {
    if (!coexistenceWorks(this.config)) {
      throw new ServiceUnavailableException(
        'Using a number next to WhatsApp Business on your phone is not available yet',
      );
    }
  }

  private async exchangeCode(code: string): Promise<string> {
    try {
      return await this.whatsapp.exchangeMetaCode(code);
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      throw new BadRequestException(
        'Your sign-in with Meta ran out of time or was already used. Nothing was connected. Start again.',
      );
    }
  }

  private async subscribe(wabaId: string, accessToken: string): Promise<void> {
    try {
      await this.whatsapp.subscribeToMeta(wabaId, accessToken);
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      throw new BadRequestException(
        `Meta did not let ${APP_NAME} receive messages for this number. Nothing was connected. Start again.`,
      );
    }
  }

  /**
   * The number that was just connected. Meta names it in the newest signup version, but older answers
   * hold only the account, which can have several numbers.
   */
  private async findPhone(wabaId: string, named: string | undefined, accessToken: string): Promise<MetaPhone> {
    let phones: MetaPhone[];
    try {
      phones = await this.whatsapp.metaPhonesOf(wabaId, accessToken);
    } catch (err) {
      if (!(err instanceof BadRequestException)) throw err;
      throw new BadRequestException('Meta did not confirm that this number is yours. Nothing was connected. Start again.');
    }
    const usable: MetaPhone[] = [];
    for (const phone of named ? phones.filter((p) => p.id === named) : phones) {
      if (await this.isUsable(phone, accessToken)) usable.push(phone);
    }
    if (usable.length === 0) {
      throw new BadRequestException(
        'This number is not in the WhatsApp Business app, or Meta has not finished linking it. Nothing was connected. Open the app on your phone, then start again.',
      );
    }
    if (usable.length === 1) return usable[0];

    const [newest, next] = usable.sort((a, b) => onboarded(b) - onboarded(a));
    if (onboarded(newest) > onboarded(next)) return newest;
    throw new BadRequestException(
      'This WhatsApp Business account has more than one number, and Meta did not say which one you chose. Nothing was connected. Start again and choose one number.',
    );
  }

  private async isUsable(phone: MetaPhone, accessToken: string): Promise<boolean> {
    try {
      return await this.whatsapp.worksNextToPhoneApp(phone.id, accessToken);
    } catch (err) {
      if (err instanceof MetaRefusedError) return false;
      throw err;
    }
  }

  /** This workspace's own row for the phone, to connect again. Any other use of the phone is refused. */
  private async findExisting(organizationId: string, phone: MetaPhone): Promise<WhatsAppNumber | null> {
    const rows = await this.numbers.findByPhone(phone.id, phone.displayPhone);
    // Phones of QR numbers in other workspaces were only typed in, so they prove nothing.
    if (rows.some((n) => n.organizationId !== organizationId && n.provider !== WhatsAppProvider.UNOFFICIAL)) {
      throw new ConflictException(
        `This number is already connected to another ${APP_NAME} workspace. Remove it there first, then connect it here.`,
      );
    }
    const own = rows.filter((n) => n.organizationId === organizationId);
    const other = own.find((n) => !n.onPhoneApp);
    if (other) {
      throw new ConflictException(
        `This phone is already in your numbers as “${other.displayName}”, connected in another way. Nothing was changed.`,
      );
    }
    return own.find((n) => n.phoneNumberId === phone.id) ?? own[0] ?? null;
  }
}

const onboarded = (phone: MetaPhone): number => phone.lastOnboardedAt?.getTime() || 0;

const eventTime = (unixSeconds: number | undefined): Date =>
  unixSeconds ? new Date(unixSeconds * 1000) : new Date();

/** Meta's times are whole seconds, so the same second counts as newer. */
const isOutdated = (number: WhatsAppNumber, at: Date): boolean =>
  !!number.linkChangedAt && at.getTime() < Math.floor(number.linkChangedAt.getTime() / 1000) * 1000;
