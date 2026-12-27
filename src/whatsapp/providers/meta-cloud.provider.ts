import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type {
  DownloadedMedia,
  DownloadMediaRequest,
  MetaLimit,
  MetaPhone,
  MetaTemplate,
  NewMetaTemplate,
  PhoneAppSync,
  SendingHealth,
  SendMediaRequest,
  SendReactionRequest,
  SendTemplateRequest,
  SendTextRequest,
  SendTextResponse,
  WhatsAppRoute,
} from '../whatsapp.types';
import { APP_LIMIT, type CloudError, describeError, describeRefusal, RATE_LIMITS } from '../send-error';
import {
  fetchFile,
  lookUpMedia,
  sendCloudMedia,
  sendCloudNumberRequest,
  sendCloudReaction,
  sendCloudTemplate,
  sendCloudText,
  type CloudEndpoint,
} from './cloud-api';

/**
 * Direct Meta WhatsApp Cloud API client.
 *
 * Stub rule: outside production, an empty META_APP_SECRET makes sends return a
 * fake id so local dev works offline. A send itself needs only the number's
 * access token, so in production it is always real, with or without the secret.
 */
const LOOKUP_TIMEOUT_MS = 20_000;
/** Accounts have far fewer numbers than this. It only stops an endless list. */
const MAX_PAGES = 20;
/** An account has 6,000 templates at most. */
const MAX_TEMPLATE_PAGES = 70;
const NO_ANSWER = 'Meta did not answer. Try again in a minute.';

interface PhonePage {
  data?: Array<{
    id: string;
    display_phone_number: string;
    verified_name?: string;
    last_onboarded_time?: string;
  }>;
  paging?: { next?: string; cursors?: { after?: string } };
}

interface TemplatePage {
  data?: Array<{
    id: string;
    name: string;
    status: string;
    category?: string;
    correct_category?: string;
    rejected_reason?: string;
  }>;
  paging?: PhonePage['paging'];
}

/** Meta answered, and said no. When it gave no answer, a ServiceUnavailableException is thrown instead. */
export class MetaRefusedError extends Error {
  readonly code: number | undefined;
  readonly subcode: number | undefined;

  constructor(
    what: string,
    readonly status: number,
    error?: CloudError,
  ) {
    const refusal = describeError(status, error);
    super(`${what} refused by Meta: ${refusal.log}`);
    this.name = 'MetaRefusedError';
    this.code = refusal.code;
    this.subcode = typeof error?.error_subcode === 'number' ? error.error_subcode : undefined;
  }
}

/** Meta wants fewer requests for a while. */
export class MetaLimitedError extends ServiceUnavailableException {
  /** A limit of our app, so asking about other numbers does not help either. The others are about one account. */
  readonly isForAll: boolean;

  constructor(message: string, code: number | undefined) {
    super(message);
    this.isForAll = code === undefined || code === APP_LIMIT;
  }
}

/** Meta writes TIER_250, TIER_2K, TIER_100K or TIER_UNLIMITED. */
export function perDayOf(tier: unknown): number | null {
  if (tier === 'TIER_UNLIMITED') return -1;
  const [, digits, thousands] = /^TIER_(\d+)(K?)$/.exec(String(tier)) ?? [];
  return digits ? Number(digits) * (thousands ? 1000 : 1) : null;
}

@Injectable()
export class MetaCloudProvider implements IWhatsAppProvider {
  readonly name = 'META' as const;
  private readonly logger = new Logger(MetaCloudProvider.name);
  private readonly graphUrl: string;
  private readonly stubMode: boolean;
  private readonly appId: string;
  private readonly appSecret: string;

  constructor(config: ConfigService<Env, true>) {
    this.appId = config.get('META_APP_ID', { infer: true });
    this.appSecret = config.get('META_APP_SECRET', { infer: true });
    this.graphUrl = config.get('META_GRAPH_API_URL', { infer: true });
    this.stubMode =
      config.get('NODE_ENV', { infer: true }) !== 'production' &&
      !this.appSecret;
  }

  async sendText(req: SendTextRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send text via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }

    return sendCloudText(this.endpoint(req), req);
  }

  async sendMedia(req: SendMediaRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send ${req.kind} via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }
    return sendCloudMedia(this.endpoint(req), req);
  }

  async sendNumberRequest(req: SendTextRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] ask for a phone number via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }
    return sendCloudNumberRequest(this.endpoint(req), req);
  }

  /**
   * Advertising has its own address since Meta's Marketing Messages API. The other one stops taking it on
   * 13 October 2027, and for accounts made since 13 April 2027 it never does. For a business that has not accepted
   * the terms of that API, Meta passes it on to the old one by itself as long as that works:
   * https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview
   */
  async sendTemplate(req: SendTemplateRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send approved message via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }
    const endpoint = this.endpoint(req);
    const messagesUrl = req.isAdvertising ? `${this.graphUrl}/${req.phoneNumberId}/marketing_messages` : endpoint.messagesUrl;
    return sendCloudTemplate({ ...endpoint, messagesUrl }, req);
  }

  async sendReaction(req: SendReactionRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send reaction via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }
    return sendCloudReaction(this.endpoint(req), req);
  }

  async downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia> {
    const headers = { Authorization: `Bearer ${req.accessToken}` };
    const { url, mimeType } = await lookUpMedia(this.graphUrl, req.mediaId, headers);
    // The token goes with this request, so only to Meta.
    if (url.protocol !== 'https:' || !/(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(url.hostname)) {
      throw new Error(`Media download refused: unexpected host ${url.hostname}`);
    }
    const file = await fetchFile(url.href, headers);
    return { ...file, mimeType: mimeType ?? file.mimeType };
  }

  /**
   * Find a phone number in a business account. Only a token with rights to the account can list it, so
   * an answer proves that whoever gave us the token may use the number. Null: not checked, in stub mode.
   */
  async findPhone(wabaId: string, phoneNumberId: string, accessToken: string): Promise<MetaPhone | null> {
    if (this.stubMode) {
      this.logger.warn(`[STUB] phone number ${phoneNumberId} not checked with Meta`);
      return null;
    }
    const phone = (await this.phonesOf(wabaId, accessToken)).find((p) => p.id === phoneNumberId);
    if (phone) return phone;
    throw new BadRequestException(
      'This phone number ID is not in that WhatsApp Business account. Check both IDs.',
    );
  }

  /** Every phone number in a business account. An answer proves the token has rights to the account. */
  async phonesOf(wabaId: string, accessToken: string): Promise<MetaPhone[]> {
    const phones: MetaPhone[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, paging } = await this.listPhones(wabaId, accessToken, after);
      for (const p of data ?? []) {
        phones.push({
          id: p.id,
          displayPhone: p.display_phone_number,
          verifiedName: p.verified_name,
          lastOnboardedAt: p.last_onboarded_time ? new Date(p.last_onboarded_time) : undefined,
        });
      }
      after = paging?.next && paging.cursors?.after;
      if (!after) break;
    }
    return phones;
  }

  /** Exchange the short-lived code from Embedded Signup for the customer's access token. */
  async exchangeCode(code: string): Promise<string> {
    const query = { client_id: this.appId, client_secret: this.appSecret, code };
    const { access_token } = await this.graph<{ access_token?: string }>('GET', 'oauth/access_token', { query });
    if (!access_token) throw new ServiceUnavailableException(NO_ANSWER);
    return access_token;
  }

  /** From now on Meta sends us everything that happens on this account's numbers. */
  async subscribe(wabaId: string, accessToken: string): Promise<void> {
    await this.graph('POST', `${wabaId}/subscribed_apps`, { accessToken });
  }

  /**
   * Whether our own Meta app gets this account's events. A token subscribes the app it was made for, which
   * can be another one, and then nothing ever arrives here. Null when we cannot know: without our own app's
   * id, or in stub mode.
   */
  async isSubscribed(wabaId: string, accessToken: string): Promise<boolean | null> {
    if (this.stubMode || !this.appId) return null;
    const { data } = await this.graph<{ data?: Array<{ whatsapp_business_api_data?: { id?: string } }> }>(
      'GET', `${wabaId}/subscribed_apps`, { accessToken },
    );
    if (!Array.isArray(data)) throw new ServiceUnavailableException(NO_ANSWER);
    return data.some((app) => String(app?.whatsapp_business_api_data?.id) === this.appId);
  }

  /**
   * Whether a token was made for our own Meta app. Only then may we unsubscribe with it: otherwise the
   * customer's other system would stop getting its messages. Meta refuses to describe tokens of other apps.
   * https://developers.facebook.com/docs/graph-api/reference/debug_token
   */
  async isOwnToken(accessToken: string): Promise<boolean> {
    const query = { input_token: accessToken, access_token: `${this.appId}|${this.appSecret}` };
    const { data } = await this.graph<{ data?: { app_id?: string | number } }>('GET', 'debug_token', { query });
    return !!this.appId && String(data?.app_id) === this.appId;
  }

  /** Meta stops sending us events of this account at once. Its numbers keep working on the phone. */
  async unsubscribe(wabaId: string, accessToken: string): Promise<void> {
    await this.graph('DELETE', `${wabaId}/subscribed_apps`, { accessToken });
  }

  /**
   * Whether a number works in the WhatsApp Business app and through the API at the same time. Numbers are
   * disconnected or let in because of this, so it throws when Meta does not really say.
   */
  async worksNextToPhoneApp(phoneNumberId: string, accessToken: string): Promise<boolean> {
    const phone = await this.graph<{ is_on_biz_app?: boolean; platform_type?: string }>('GET', phoneNumberId, {
      accessToken,
      query: { fields: 'is_on_biz_app,platform_type' },
    });
    if (typeof phone?.platform_type !== 'string') throw new ServiceUnavailableException(NO_ANSWER);
    return phone.is_on_biz_app === true && phone.platform_type === 'CLOUD_API';
  }

  /**
   * Whether Meta lets a number send, as a whole: a limit on new chats still counts as sending. Null in stub
   * mode. https://developers.facebook.com/documentation/business-messaging/whatsapp/support/health-status
   */
  async sendingHealth(phoneNumberId: string, accessToken: string): Promise<SendingHealth | null> {
    if (this.stubMode) return null;
    const { health_status: health } = await this.graph<{
      health_status?: { can_send_message?: string; entities?: Array<{ errors?: Array<{ error_code?: number }> }> };
    }>('GET', phoneNumberId, { accessToken, query: { fields: 'health_status' } });
    if (typeof health?.can_send_message !== 'string') throw new ServiceUnavailableException(NO_ANSWER);
    const errors = (health.entities ?? []).flatMap((e) => e?.errors ?? []);
    return {
      canSend: health.can_send_message !== 'BLOCKED',
      isUnlimited: health.can_send_message === 'AVAILABLE',
      codes: errors.map((e) => Number(e?.error_code)).filter((code) => Number.isFinite(code)),
    };
  }

  /** The number of an account's time zone in Meta's own list. Null in stub mode. */
  async timeZoneOf(wabaId: string, accessToken: string): Promise<number | null> {
    if (this.stubMode) return null;
    const { timezone_id: id } = await this.graph<{ timezone_id?: string | number }>('GET', wabaId, {
      accessToken,
      query: { fields: 'timezone_id' },
    });
    return id === undefined || id === '' ? null : Number(id);
  }

  /** Ask Meta to copy names or older chats from the phone. Returns the id Meta's support asks for. */
  async requestPhoneAppSync(
    phoneNumberId: string,
    accessToken: string,
    what: PhoneAppSync,
  ): Promise<string | null> {
    const { request_id } = await this.graph<{ request_id?: string }>('POST', `${phoneNumberId}/smb_app_data`, {
      accessToken,
      body: { messaging_product: 'whatsapp', sync_type: what },
    });
    return request_id ?? null;
  }

  /** Send a message to be approved. Meta answers at once with its id, and decides later. */
  async createTemplate(
    wabaId: string,
    accessToken: string,
    { name, language, category, text, examples, asksForNumber }: NewMetaTemplate,
  ): Promise<{ id?: string; status?: string; category?: string }> {
    if (this.stubMode) return { id: `stub-${randomUUID()}`, status: 'PENDING', category };
    const { id, ...rest } = await this.graph<{ id?: string | number; status?: string; category?: string }>(
      'POST', `${wabaId}/message_templates`, {
        accessToken,
        body: {
          name,
          language,
          category,
          parameter_format: 'POSITIONAL',
          components: [
            { type: 'BODY', text, ...(examples.length > 0 && { example: { body_text: [examples] } }) },
            ...(asksForNumber ? [{ type: 'BUTTONS', buttons: [{ type: 'REQUEST_CONTACT_INFO' }] }] : []),
          ],
        },
      },
    );
    return { ...rest, id: id === undefined ? undefined : String(id) };
  }

  /** Every template of a business account, also those made elsewhere. Null in stub mode. */
  async templatesOf(
    wabaId: string,
    accessToken: string,
  ): Promise<{ templates: MetaTemplate[]; isComplete: boolean } | null> {
    if (this.stubMode) return null;
    const templates: MetaTemplate[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_TEMPLATE_PAGES; page++) {
      const { data, paging } = await this.graph<TemplatePage>('GET', `${wabaId}/message_templates`, {
        accessToken,
        query: {
          fields: 'id,name,status,category,correct_category,rejected_reason',
          limit: '100',
          ...(after && { after }),
        },
      });
      if (!Array.isArray(data)) throw new ServiceUnavailableException(NO_ANSWER);
      for (const t of data) {
        templates.push({
          id: String(t.id),
          name: t.name,
          status: t.status,
          category: t.category,
          correctCategory: t.correct_category,
          rejectedReason: t.rejected_reason,
        });
      }
      after = paging?.next && paging.cursors?.after;
      if (!after) return { templates, isComplete: true };
    }
    return { templates, isComplete: false };
  }

  /**
   * How many people a day may be written to first. The limit is one for all numbers of a business. Null in stub
   * mode. https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits
   */
  async limitOf(wabaId: string, phoneNumberId: string, accessToken: string): Promise<MetaLimit | null> {
    if (this.stubMode) return null;
    const { whatsapp_business_manager_messaging_limit: tier } = await this.graph<{ whatsapp_business_manager_messaging_limit?: string }>(
      'GET', phoneNumberId, { accessToken, query: { fields: 'whatsapp_business_manager_messaging_limit' } },
    );
    const { owner_business_info: owner } = await this.graph<{ owner_business_info?: { id?: string | number } }>(
      'GET', wabaId, { accessToken, query: { fields: 'owner_business_info' } },
    ).catch((err: unknown) => {
      if (err instanceof MetaRefusedError) return { owner_business_info: undefined }; // the limit counts all the same
      throw err;
    });
    return { businessId: owner?.id ? String(owner.id) : null, perDay: perDayOf(tier) };
  }

  /** With the id only this one is deleted, not the same name in other languages. */
  async deleteTemplate(wabaId: string, accessToken: string, id: string, name: string): Promise<void> {
    if (this.stubMode) return;
    await this.graph('DELETE', `${wabaId}/message_templates`, { accessToken, query: { hsm_id: id, name } });
  }

  private async graph<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    { accessToken, query, body }: { accessToken?: string; query?: Record<string, string>; body?: object },
  ): Promise<T> {
    const what = `${method} ${path.replace(/^\d+/, '<id>')}`;
    const url = new URL(`${this.graphUrl}/${path}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    let res: Response;
    let answer: { error?: CloudError } | null;
    try {
      res = await fetch(url, {
        method,
        headers: {
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      answer = (await res.json().catch(() => null)) as typeof answer;
    } catch (err) {
      this.logger.warn(`${what} got no answer: ${(err as Error).name}`);
      throw new ServiceUnavailableException(NO_ANSWER);
    }
    // For a change the status says enough. Something we asked for has to be complete.
    if (res.ok && (answer || method !== 'GET')) return (answer ?? {}) as T;
    const refused = new MetaRefusedError(what, res.status, answer?.error);
    const { code } = refused;
    this.logger.warn(res.ok ? `${what} got only part of an answer` : refused.message);
    if (res.status === 429 || (code !== undefined && RATE_LIMITS.has(code))) {
      throw new MetaLimitedError(NO_ANSWER, code);
    }
    if (res.ok || res.status >= 500) throw new ServiceUnavailableException(NO_ANSWER);
    throw refused;
  }

  private async listPhones(wabaId: string, accessToken: string, after?: string): Promise<PhonePage> {
    const url = new URL(`${this.graphUrl}/${encodeURIComponent(wabaId)}/phone_numbers`);
    url.searchParams.set('fields', 'id,display_phone_number,verified_name,last_onboarded_time');
    url.searchParams.set('limit', '100');
    if (after) url.searchParams.set('after', after);
    let res: Response;
    let body: string;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      body = await res.text();
    } catch (err) {
      this.logger.warn(`Phone number lookup failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException(NO_ANSWER);
    }
    if (res.ok) {
      try {
        return JSON.parse(body) as PhonePage;
      } catch {
        throw new ServiceUnavailableException(NO_ANSWER);
      }
    }
    this.logger.warn(`Phone number lookup refused: ${describeRefusal(res.status, body).log}`);
    if (res.status === 429 || res.status >= 500) {
      throw new ServiceUnavailableException(NO_ANSWER);
    }
    throw new BadRequestException(
      'Meta did not accept this access token for that WhatsApp Business account. Check the account ID and the token.',
    );
  }

  private endpoint(route: WhatsAppRoute): CloudEndpoint {
    const base = `${this.graphUrl}/${route.phoneNumberId}`;
    return {
      name: 'Meta',
      messagesUrl: `${base}/messages`,
      mediaUrl: `${base}/media`,
      headers: { Authorization: `Bearer ${route.accessToken}` },
      wantsPlus: true,
    };
  }
}
