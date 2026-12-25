import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { parseSecretList, type Env } from 'src/config/env.schema';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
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
const HISTORY_SYNC_DELAY_MS = 45_000;

/**
 * Unofficial (OpenWA gateway) onboarding — the QR / pairing-code link flow.
 *
 * Unlike Meta/360dialog there is no phone_number_id, WABA, or access token to collect. A number is
 * created, a gateway session is started, and the customer links it by scanning a QR (or entering a
 * pairing code) in WhatsApp → Linked Devices. The number becomes active on `ready`, seen either by the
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
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();
    const apiKey = this.config.get('UNOFFICIAL_GATEWAY_API_KEY', { infer: true });
    // Without the secret every inbound event would be rejected, so refuse before creating anything.
    if (this.isProduction && !this.webhookSecret) {
      throw new ServiceUnavailableException(
        'UNOFFICIAL_GATEWAY_WEBHOOK_SECRET must be set before connecting numbers',
      );
    }

    // Session name: alphanumeric + hyphens, matching the gateway's CreateSessionDto constraint.
    const name = `uw-${randomUUID().replace(/-/g, '')}`;

    let sessionId: string;
    if (this.stubMode) {
      sessionId = `stub-${name}`;
      this.logger.warn(`[STUB] created fake session ${sessionId} (no real gateway)`);
    } else {
      const session = await this.gatewayFetch<GatewaySession>('POST', '/sessions', { name });
      sessionId = session.id;
      // Start linking so the engine produces a QR. Tolerate a gateway that already auto-started.
      try {
        await this.gatewayFetch<GatewaySession>('POST', `/sessions/${sessionId}/start`);
      } catch (err) {
        this.logger.warn(`Session ${sessionId} start returned an error (continuing): ${(err as Error).message}`);
      }
      // Tell the gateway where to deliver inbound events for this session.
      await this.registerWebhook(sessionId);
    }

    // phoneNumberId == gateway session id: one key for send routing and inbound webhook lookup.
    return this.numbers.create(params.organizationId, {
      provider: WhatsAppProvider.UNOFFICIAL,
      externalId: sessionId,
      phoneNumberId: sessionId,
      wabaId: null,
      displayPhone: params.displayPhone,
      displayName: params.displayName,
      accessToken: this.stubMode ? 'stub' : apiKey,
      engine: params.engine ?? null,
      isActive: false,
    });
  }

  async getConnectionStatus(organizationId: string, numberId: string): Promise<ConnectionStatusDto> {
    this.assertEnabled();
    const { sessionId, isActive } = await this.resolveSession(organizationId, numberId);

    if (this.stubMode) {
      return this.stubConnectionStatus(organizationId, numberId, sessionId, isActive);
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

    let connected = false;
    if (session.status === GATEWAY_READY) {
      connected = await this.reconcileReady(organizationId, numberId, session, isActive);
    }

    return { status: session.status, connected, qrCode };
  }

  async requestPairingCode(
    organizationId: string,
    numberId: string,
    phoneNumber: string,
  ): Promise<UnofficialPairingCodeResponseDto> {
    this.assertEnabled();
    const { sessionId } = await this.resolveSession(organizationId, numberId);
    if (this.stubMode) {
      return { pairingCode: 'STUB1234', status: 'qr_ready' };
    }
    const res = await this.gatewayFetch<GatewayPairingCode>(
      'POST',
      `/sessions/${sessionId}/pairing-code`,
      { phoneNumber },
    );
    return { pairingCode: res.pairingCode, status: res.status };
  }

  async disconnect(organizationId: string, numberId: string): Promise<WhatsAppNumberDto> {
    const { sessionId } = await this.resolveSession(organizationId, numberId);
    if (this.stubMode) {
      this.stubPolls.delete(numberId);
    } else {
      await this.logoutSession(sessionId);
    }
    this.historyScheduled.delete(numberId); // a later re-link imports history again
    return this.numbers.update(organizationId, numberId, { isActive: false });
  }

  /** Best effort: unlink the device before its number is deleted. Never blocks the deletion. */
  async logoutBeforeDelete(organizationId: string, numberId: string): Promise<void> {
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL || !number.externalId || this.stubMode) return;
    await this.logoutSession(number.externalId);
  }

  private async logoutSession(sessionId: string): Promise<void> {
    try {
      await this.gatewayFetch<GatewaySession>('POST', `/sessions/${sessionId}/logout`);
    } catch (err) {
      // Logging out a session that is already gone is not an error worth failing the request over.
      this.logger.warn(`Logout of session ${sessionId} failed (continuing): ${(err as Error).message}`);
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
      await this.deactivate(number, eventStatus);
      return;
    }

    if (session.status === GATEWAY_READY) {
      await this.reconcileReady(number.organizationId, number.id, session, number.isActive);
    } else if (GATEWAY_DOWN.has(session.status) || eventStatus !== GATEWAY_READY) {
      await this.deactivate(number, session.status);
    }
  }

  private async deactivate(number: WhatsAppNumber, status: string): Promise<void> {
    if (!number.isActive) return;
    this.logger.warn(`Number ${number.id} session is ${status} — marking inactive`);
    await this.numbers.update(number.organizationId, number.id, { isActive: false });
  }

  /** Dev stub: serve a placeholder QR for a few polls, then report ready and activate the number. */
  private async stubConnectionStatus(
    organizationId: string,
    numberId: string,
    sessionId: string,
    isActive: boolean,
  ): Promise<ConnectionStatusDto> {
    const polls = (this.stubPolls.get(numberId) ?? 0) + 1;
    this.stubPolls.set(numberId, polls);

    if (polls <= STUB_POLLS_BEFORE_READY) {
      // A fresh placeholder each poll so the QR visibly "refreshes" like a real one.
      return { status: 'qr_ready', connected: false, qrCode: buildStubQr(`${sessionId}:${polls}`) };
    }

    if (!isActive) await this.numbers.update(organizationId, numberId, { isActive: true });
    this.stubPolls.delete(numberId);
    return { status: 'ready', connected: true, qrCode: null };
  }

  /** Activate on ready, reconciling the WhatsApp-reported phone against displayPhone. */
  private async reconcileReady(
    organizationId: string,
    numberId: string,
    session: GatewaySession,
    alreadyActive: boolean,
  ): Promise<boolean> {
    const reported = (session.phone ?? session.phoneNumber ?? '').replace(/\D/g, '');
    const expected = (await this.numbers.getEntity(organizationId, numberId)).displayPhone.replace(/\D/g, '');

    if (reported && expected && reported !== expected) {
      this.logger.warn(
        `Number ${numberId} linked phone ${reported} does not match expected ${expected} — leaving inactive`,
      );
      if (alreadyActive) await this.numbers.update(organizationId, numberId, { isActive: false });
      return false;
    }

    if (!alreadyActive) {
      await this.numbers.update(organizationId, numberId, { isActive: true });
      this.scheduleHistorySync(organizationId, numberId);
    }
    return true;
  }

  /**
   * Backfill history in the background once per link. The wwebjs engine needs time after link to
   * index chats in WhatsApp Web, so give it a generous head start.
   */
  private scheduleHistorySync(organizationId: string, numberId: string): void {
    if (this.historyScheduled.has(numberId)) return;
    this.historyScheduled.add(numberId);
    setTimeout(
      () => this.historySync.syncInBackground(organizationId, numberId),
      HISTORY_SYNC_DELAY_MS,
    ).unref();
  }

  private async resolveSession(
    organizationId: string,
    numberId: string,
  ): Promise<{ sessionId: string; isActive: boolean }> {
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException('Not an unofficial number');
    }
    if (!number.externalId) {
      throw new BadRequestException('Number has no gateway session');
    }
    return { sessionId: number.externalId, isActive: number.isActive };
  }

  private assertEnabled(): void {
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
    try {
      await this.gatewayFetch<unknown>('POST', `/sessions/${sessionId}/webhooks`, body);
      this.logger.log(`Registered inbound webhook for session ${sessionId} -> ${url}`);
    } catch (err) {
      this.logger.error(
        `Failed to register webhook for session ${sessionId}: ${(err as Error).message}`,
      );
    }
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
      const text = await res.text();
      this.logger.error(`Gateway ${method} ${path} failed: ${res.status} ${text}`);
      throw new BadRequestException(`Gateway request failed (${res.status})`);
    }
    return (await res.json()) as T;
  }
}
