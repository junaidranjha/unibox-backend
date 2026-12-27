import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OutageCause, OutageResult, WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { parseSecretList, type Env } from 'src/config/env.schema';
import { describeRefusal } from 'src/whatsapp/send-error';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import { lostBecause } from './number-outages';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import { buildStubQr } from './stub-qr';
import type {
  ConnectionStatusDto,
  UnofficialPairingCodeResponseDto,
  WhatsAppNumberDto,
} from './dto/whatsapp-number.dto';

/** In stub mode, show the QR for this many polls before flipping the session to ready. */
const STUB_POLLS_BEFORE_READY = 3;

/** Shapes returned by the OpenWA gateway (see its session DTOs). */
interface GatewaySession {
  id: string;
  name: string;
  status: string; // SessionStatus: disconnected|initializing|qr_ready|authenticating|ready|action_required|failed
  phone?: string | null; // public OpenWA
  phoneNumber?: string | null; // other gateway builds
  pushName?: string | null;
}
interface GatewayQrCode {
  qrCode: string;
  status: string;
}
interface GatewayPairingCode {
  pairingCode: string;
  status: string;
}

const GATEWAY_READY = 'ready';
const GATEWAY_QR_READY = 'qr_ready';
/** Session states in which nothing can be sent. The rest (e.g. initializing) are transitions. */
const GATEWAY_DOWN = new Set(['disconnected', 'failed', 'action_required', GATEWAY_QR_READY]);
/** Already on the way to ready. */
const GATEWAY_STARTING = new Set(['initializing', 'authenticating']);
const HISTORY_SYNC_DELAY_MS = 45_000;

/** The gateway answered with an error. Clients see a 400; `gatewayStatus` is for our own decisions. */
class GatewayError extends BadRequestException {
  constructor(readonly gatewayStatus: number) {
    super('The WhatsApp connection service refused this. Try again, or use the QR code.');
  }
}

const WRONG_PHONE: ConnectionStatusDto = {
  status: 'disconnected',
  connected: false,
  qrCode: null,
  problem: 'WRONG_PHONE',
};

type PhoneCheck = 'right' | 'wrong' | 'unknown';

/** Is the phone linked to this session the one the number was added for? */
function comparePhone(number: WhatsAppNumber, session: GatewaySession): PhoneCheck {
  const linked = (session.phone ?? session.phoneNumber ?? '').replace(/\D/g, '');
  if (!linked) return 'unknown';
  return linked === number.displayPhone.replace(/\D/g, '') ? 'right' : 'wrong';
}

/**
 * Unofficial (OpenWA gateway) onboarding — the QR / pairing-code link flow.
 *
 * Unlike Meta/360dialog there is no phone_number_id, WABA, or access token to collect. A number is
 * created, a gateway session is started, and the customer links it by scanning a QR (or entering a
 * pairing code) in WhatsApp → Linked Devices. The number counts as connected on `ready`, seen either by the
 * UI polling getConnectionStatus or by the gateway's session.status webhook (handleSessionStatus).
 *
 * Off unless UNOFFICIAL_ENABLED is true. Disconnect and delete keep working either way.
 *
 * See docs/providers/unofficial-wa-provider.spec.md, Chapter 2 (Session Lifecycle).
 *
 * Note: OpenWA's engine is global per gateway instance (ENGINE_TYPE), so the number's `engine` hint
 * selects which gateway pool it is homed to — day one there is a single Baileys gateway, so the hint
 * is recorded but routing uses UNOFFICIAL_GATEWAY_URL. Per-session scoped keys (Chapter 3) are a
 * follow-up; day one every number stores the shared operator key in accessToken.
 */
@Injectable()
export class UnofficialOnboardingService {
  private readonly logger = new Logger(UnofficialOnboardingService.name);
  /** Stub-mode only: per-number poll counter used to simulate the qr_ready → ready transition. */
  private readonly stubPolls = new Map<string, number>();
  /** Numbers whose history sync this process already scheduled, so a flapping session syncs once. */
  private readonly historyScheduled = new Set<string>();
  /** Sessions dropped because another phone was linked. Never used again, even if unlinking failed. */
  private readonly rejectedSessions = new Set<string>();
  /** Reconnects in progress, so two people pressing the button do not create two sessions. */
  private readonly reconnecting = new Map<string, Promise<ConnectionStatusDto>>();

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
    private readonly historySync: UnofficialHistorySyncService,
  ) {}

  private get isProduction(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  private get stubMode(): boolean {
    return !this.isProduction && this.config.get('UNOFFICIAL_GATEWAY_STUB', { infer: true }) === true;
  }

  async connect(params: {
    organizationId: string;
    displayName: string;
    displayPhone: string;
    engine?: 'BAILEYS' | 'WWEBJS';
    /** Who accepted that WhatsApp may block the number. */
    riskAcceptedById: string;
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();
    const apiKey = this.config.get('UNOFFICIAL_GATEWAY_API_KEY', { infer: true });
    // Without the secret every inbound event would be rejected, so refuse before creating anything.
    if (this.isProduction && !this.webhookSecret) {
      throw new ServiceUnavailableException(
        'UNOFFICIAL_GATEWAY_WEBHOOK_SECRET must be set before connecting numbers',
      );
    }

    await this.numbers.assertPhoneIsNew(params.organizationId, params.displayPhone);
    const sessionId = await this.createSession();

    // phoneNumberId == gateway session id: one key for send routing and inbound webhook lookup.
    try {
      return await this.numbers.create(params.organizationId, {
        provider: WhatsAppProvider.UNOFFICIAL,
        externalId: sessionId,
        phoneNumberId: sessionId,
        wabaId: null,
        displayPhone: params.displayPhone,
        displayName: params.displayName,
        accessToken: this.stubMode ? 'stub' : apiKey,
        engine: params.engine ?? null,
        isConnected: false,
        riskAcceptedById: params.riskAcceptedById,
      });
    } catch (err) {
      // For example, somebody added the same phone at this moment. Nobody would use the session.
      if (!this.stubMode) await this.logoutSession(sessionId);
      throw err;
    }
  }

  /** Create and start a gateway session, and tell the gateway where to send its events. */
  private async createSession(): Promise<string> {
    // Session name: alphanumeric + hyphens, matching the gateway's CreateSessionDto constraint.
    const name = `uw-${randomUUID().replace(/-/g, '')}`;
    if (this.stubMode) {
      this.logger.warn(`[STUB] created fake session stub-${name} (no real gateway)`);
      return `stub-${name}`;
    }
    const { id } = await this.gatewayFetch<GatewaySession>('POST', '/sessions', { name });
    // Start linking so the engine produces a QR. Tolerate a gateway that already auto-started.
    try {
      await this.gatewayFetch<GatewaySession>('POST', `/sessions/${id}/start`);
    } catch (err) {
      this.logger.warn(`Session ${id} start returned an error (continuing): ${(err as Error).message}`);
    }
    try {
      await this.registerWebhook(id);
    } catch (err) {
      // Without it the number would look connected but never receive a message.
      this.logger.error(`Webhook for session ${id} not registered: ${(err as Error).message}`);
      await this.logoutSession(id);
      throw new ServiceUnavailableException('Could not prepare the connection. Try again.');
    }
    return id;
  }

  /**
   * Link an existing number again. The number keeps its row, and so its chats, staff and colour. The
   * gateway may reconnect by itself with its saved login; otherwise it offers a new QR code. Only the
   * number's own phone is accepted (see reconcileReady), so chats of two phones cannot mix.
   */
  async reconnect(organizationId: string, numberId: string): Promise<ConnectionStatusDto> {
    this.assertEnabled();
    const number = await this.getUnofficial(organizationId, numberId);
    let running = this.reconnecting.get(numberId);
    if (!running) {
      running = this.startReconnect(number).finally(() => this.reconnecting.delete(numberId));
      this.reconnecting.set(numberId, running);
    }
    return running;
  }

  private async startReconnect(number: WhatsAppNumber): Promise<ConnectionStatusDto> {
    const { organizationId, id: numberId, externalId: sessionId } = number;
    this.historyScheduled.delete(numberId); // import what was missed while it was down
    if (this.stubMode) {
      this.stubPolls.delete(numberId);
      await this.numbers.setConnected(organizationId, numberId, false);
      return { status: 'initializing', connected: false, qrCode: null };
    }

    if (!sessionId) return this.startNewSession(number);
    let session: GatewaySession;
    try {
      session = await this.gatewayFetch<GatewaySession>('GET', `/sessions/${sessionId}`);
    } catch (err) {
      if (!(err instanceof GatewayError) || err.gatewayStatus !== 404) throw err;
      return this.startNewSession(number);
    }

    const current = await this.getConnectionStatus(organizationId, numberId);
    if (current.problem === 'WRONG_PHONE') return this.startNewSession(number);
    if (current.connected || session.status === GATEWAY_QR_READY) return current;
    if (!GATEWAY_STARTING.has(session.status)) {
      try {
        await this.gatewayFetch<GatewaySession>('POST', `/sessions/${sessionId}/start`);
      } catch (err) {
        // 400: already starting. 409: still cleaning up after a logout; the person can try again.
        if (!(err instanceof GatewayError) || err.gatewayStatus !== 400) {
          if (err instanceof GatewayError && err.gatewayStatus === 409) {
            throw new ServiceUnavailableException('Still disconnecting. Try again in a few seconds.');
          }
          throw err;
        }
      }
    }
    return { status: 'initializing', connected: false, qrCode: null };
  }

  private async startNewSession(number: WhatsAppNumber): Promise<ConnectionStatusDto> {
    const sessionId = await this.createSession();
    await this.numbers.replaceSession(number.organizationId, number.id, {
      sessionId,
      accessToken: this.config.get('UNOFFICIAL_GATEWAY_API_KEY', { infer: true }),
    });
    return { status: 'initializing', connected: false, qrCode: null };
  }

  async getConnectionStatus(organizationId: string, numberId: string): Promise<ConnectionStatusDto> {
    this.assertEnabled();
    const number = await this.getUnofficial(organizationId, numberId);
    const { externalId: sessionId, isConnected } = number;
    // The session was dropped because of the wrong phone (see rejectPhone).
    if (!sessionId) return WRONG_PHONE;

    if (this.stubMode) {
      return this.stubConnectionStatus(organizationId, numberId, sessionId, isConnected);
    }

    if (this.rejectedSessions.has(sessionId)) {
      await this.rejectPhone(number); // unlinking it failed before
      return WRONG_PHONE;
    }

    const session = await this.gatewayFetch<GatewaySession>('GET', `/sessions/${sessionId}`);

    let qrCode: string | null = null;
    if (session.status === GATEWAY_QR_READY) {
      try {
        const qr = await this.gatewayFetch<GatewayQrCode>('GET', `/sessions/${sessionId}/qr`);
        qrCode = qr.qrCode;
      } catch (err) {
        // QR can be momentarily unavailable between states; treat as not-ready-yet rather than error.
        this.logger.debug(`QR not available for ${sessionId}: ${(err as Error).message}`);
      }
    }

    if (session.status !== GATEWAY_READY) return { status: session.status, connected: false, qrCode };
    switch (await this.reconcileReady(number, session)) {
      case 'right':
        return { status: session.status, connected: true, qrCode };
      case 'wrong':
        return WRONG_PHONE;
      default: // linked, but WhatsApp has not told the gateway which phone it is yet
        return { status: 'authenticating', connected: false, qrCode };
    }
  }

  async requestPairingCode(
    organizationId: string,
    numberId: string,
    phoneNumber: string,
  ): Promise<UnofficialPairingCodeResponseDto> {
    this.assertEnabled();
    const { externalId: sessionId } = await this.getUnofficial(organizationId, numberId);
    if (this.stubMode) {
      return { pairingCode: 'STUB1234', status: 'qr_ready' };
    }
    if (!sessionId) throw new BadRequestException('Start connecting the number again first');
    const res = await this.gatewayFetch<GatewayPairingCode>(
      'POST',
      `/sessions/${sessionId}/pairing-code`,
      { phoneNumber },
    );
    return { pairingCode: res.pairingCode, status: res.status };
  }

  async disconnect(organizationId: string, numberId: string): Promise<WhatsAppNumberDto> {
    const { externalId: sessionId } = await this.getUnofficial(organizationId, numberId);
    if (this.stubMode) {
      this.stubPolls.delete(numberId);
    } else if (sessionId) {
      await this.logoutSession(sessionId);
    }
    this.historyScheduled.delete(numberId); // a later re-link imports history again
    return this.numbers.setConnected(organizationId, numberId, false, { kind: 'ended here' });
  }

  /** Best effort: unlink the device before its number is deleted. Never blocks the deletion. */
  async logoutBeforeDelete(organizationId: string, numberId: string): Promise<void> {
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL || !number.externalId || this.stubMode) return;
    await this.logoutSession(number.externalId);
  }

  /** Returns false when the phone may still be linked. */
  private async logoutSession(sessionId: string): Promise<boolean> {
    try {
      await this.gatewayFetch<GatewaySession>('POST', `/sessions/${sessionId}/logout`);
      return true;
    } catch (err) {
      // Logging out a session that is already gone is not an error worth failing the request over.
      this.logger.warn(`Logout of session ${sessionId} failed (continuing): ${(err as Error).message}`);
      return err instanceof GatewayError && err.gatewayStatus === 404;
    }
  }

  /**
   * Whether messages of this number's session may be stored. While the number counts as connected
   * its phone has been checked. Otherwise the session is asked, because a message can arrive before
   * its "ready" event was handled. Throws when that is not possible, so the queue tries again.
   */
  async isRightPhone(number: WhatsAppNumber): Promise<boolean> {
    if (this.rejectedSessions.has(number.phoneNumberId)) return false;
    if (number.isConnected || this.stubMode) return true;
    if (!this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true })) return true;

    let session: GatewaySession;
    try {
      session = await this.gatewayFetch<GatewaySession>('GET', `/sessions/${number.phoneNumberId}`);
    } catch (err) {
      // The session is gone, so this is a late message from the time it was connected.
      if (err instanceof GatewayError && err.gatewayStatus === 404) return true;
      throw err;
    }
    const phone = comparePhone(number, session);
    if (phone === 'wrong') await this.rejectPhone(number);
    else if (phone === 'unknown' && !GATEWAY_DOWN.has(session.status)) {
      throw new Error(`Session of number ${number.id} does not report its phone yet`);
    }
    return phone !== 'wrong';
  }

  /**
   * Another phone than this number's was linked. Unlink it at once and forget the session, so that
   * messages of that phone still on their way match no number. `externalId` null means this happened.
   */
  private async rejectPhone(number: WhatsAppNumber): Promise<void> {
    const sessionId = number.phoneNumberId;
    this.logger.warn(`Number ${number.id}: a different phone was linked, unlinking it`);
    this.rejectedSessions.add(sessionId);
    if (await this.logoutSession(sessionId)) {
      await this.numbers.dropSession(number.organizationId, number.id, sessionId);
    } else if (number.isConnected) {
      // Keep the session id: the next check tries to unlink the phone again.
      await this.numbers.setConnected(number.organizationId, number.id, false, lostBecause(OutageCause.QR));
    }
  }

  /**
   * Apply a gateway session.status event. Events can arrive late or out of order, so the session's
   * current state decides; the event only says when to look.
   */
  async handleSessionStatus(number: WhatsAppNumber, eventStatus: string): Promise<void> {
    // A job queued before QR numbers were turned off must not activate anything.
    if (!this.config.get('UNOFFICIAL_ENABLED', { infer: true }) || this.stubMode) return;
    if (eventStatus !== GATEWAY_READY && !GATEWAY_DOWN.has(eventStatus)) return;

    let session: GatewaySession;
    try {
      session = await this.gatewayFetch<GatewaySession>('GET', `/sessions/${number.phoneNumberId}`);
    } catch (err) {
      // We cannot check the phone, so let the queue retry rather than activate blindly.
      if (eventStatus === GATEWAY_READY) throw err;
      await this.markDisconnected(number, eventStatus);
      return;
    }

    if (session.status === GATEWAY_READY) {
      // The queue tries again, by which time the phone is usually known.
      if ((await this.reconcileReady(number, session)) === 'unknown') {
        throw new Error(`Session of number ${number.id} does not report its phone yet`);
      }
    } else if (GATEWAY_DOWN.has(session.status) || eventStatus !== GATEWAY_READY) {
      await this.markDisconnected(number, session.status);
    }
  }

  private async markDisconnected(number: WhatsAppNumber, status: string): Promise<void> {
    if (!number.isConnected) return;
    this.logger.warn(`Number ${number.id} session is ${status} — marking not connected`);
    await this.numbers.setConnected(number.organizationId, number.id, false, lostBecause(OutageCause.QR));
  }

  /** Dev stub: serve a placeholder QR for a few polls, then report ready and connect the number. */
  private async stubConnectionStatus(
    organizationId: string,
    numberId: string,
    sessionId: string,
    isConnected: boolean,
  ): Promise<ConnectionStatusDto> {
    const polls = (this.stubPolls.get(numberId) ?? 0) + 1;
    this.stubPolls.set(numberId, polls);

    if (polls <= STUB_POLLS_BEFORE_READY) {
      // A fresh placeholder each poll so the QR visibly "refreshes" like a real one.
      return { status: 'qr_ready', connected: false, qrCode: buildStubQr(`${sessionId}:${polls}`) };
    }

    if (!isConnected) {
      await this.numbers.setConnected(organizationId, numberId, true, { kind: 'back', at: new Date(), fetching: false });
    }
    this.stubPolls.delete(numberId);
    return { status: 'ready', connected: true, qrCode: null };
  }

  /** The session is linked: count the number as connected only if it is the right phone. */
  private async reconcileReady(number: WhatsAppNumber, session: GatewaySession): Promise<PhoneCheck> {
    const rejected = this.rejectedSessions.has(number.phoneNumberId);
    const phone = rejected ? 'wrong' : comparePhone(number, session);
    if (phone === 'wrong') {
      await this.rejectPhone(number);
    } else if (phone === 'right' && !number.isConnected) {
      // Also when it came back by itself: people wrote meanwhile.
      if (await this.numbers.hasMissed(number.id)) this.historyScheduled.delete(number.id);
      const fetching = !this.historyScheduled.has(number.id);
      await this.numbers.setConnected(number.organizationId, number.id, true, { kind: 'back', at: new Date(), fetching });
      this.scheduleHistorySync(number.organizationId, number.id);
    }
    // An already connected number was checked before, so a missing phone changes nothing.
    return phone === 'unknown' && number.isConnected ? 'right' : phone;
  }

  /**
   * Backfill history in the background once per link. The wwebjs engine needs time after link to
   * index chats in WhatsApp Web, so give it a generous head start.
   */
  private scheduleHistorySync(organizationId: string, numberId: string): void {
    if (this.historyScheduled.has(numberId)) return;
    this.historyScheduled.add(numberId);
    setTimeout(
      () =>
        this.historySync
          .syncInBackground(organizationId, numberId)
          .catch(async (err) => {
            this.logger.warn(`No history for ${numberId}: ${(err as Error).message}`);
            await this.numbers.recordFetched(organizationId, numberId, OutageResult.NOTHING);
          })
          .catch((err) => this.logger.error(`History of ${numberId}: ${(err as Error).message}`)),
      HISTORY_SYNC_DELAY_MS,
    ).unref();
  }

  private async getUnofficial(organizationId: string, numberId: string): Promise<WhatsAppNumber> {
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException('This number is not connected with a QR code');
    }
    return number;
  }

  /** Before anything else is asked or saved. */
  assertEnabled(): void {
    if (!this.config.get('UNOFFICIAL_ENABLED', { infer: true })) {
      throw new ServiceUnavailableException('QR-linked numbers are turned off on this server');
    }
    if (this.stubMode) return;
    const url = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true });
    const apiKey = this.config.get('UNOFFICIAL_GATEWAY_API_KEY', { infer: true });
    if (!url || !apiKey) {
      throw new ServiceUnavailableException(
        'Unofficial gateway is not configured (set UNOFFICIAL_GATEWAY_URL and UNOFFICIAL_GATEWAY_API_KEY)',
      );
    }
  }

  /** The current secret; later entries are old ones still accepted during a rotation. */
  private get webhookSecret(): string | undefined {
    return parseSecretList(this.config.get('UNOFFICIAL_GATEWAY_WEBHOOK_SECRET', { infer: true }))[0];
  }

  private async registerWebhook(sessionId: string): Promise<void> {
    const url = this.config.get('UNOFFICIAL_GATEWAY_INBOUND_URL', { infer: true });
    if (!url) {
      this.logger.warn(
        `No UNOFFICIAL_GATEWAY_INBOUND_URL set; session ${sessionId} will not receive inbound events`,
      );
      return;
    }
    const secret = this.webhookSecret;
    const body: Record<string, unknown> = {
      url,
      events: ['message.received', 'message.sent', 'message.ack', 'session.status'],
      retryCount: 3,
    };
    if (secret) body.secret = secret;
    await this.gatewayFetch<unknown>('POST', `/sessions/${sessionId}/webhooks`, body);
    this.logger.log(`Registered inbound webhook for session ${sessionId} -> ${url}`);
  }

  private async gatewayFetch<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const base = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    const apiKey = this.config.get('UNOFFICIAL_GATEWAY_API_KEY', { infer: true });
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'X-API-Key': apiKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ServiceUnavailableException(`Gateway unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      this.logger.error(`Gateway ${method} ${path} failed: ${describeRefusal(res.status, await res.text()).log}`);
      throw new GatewayError(res.status);
    }
    return (await res.json()) as T;
  }
}
