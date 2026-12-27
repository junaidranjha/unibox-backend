import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeTemplates, isRefusal } from './fake-templates';

/**
 * A small copy of the parts of Meta's Graph API that connecting a number uses, for tests. It answers in the
 * shapes of Meta's documentation and refuses what Meta refuses. Everything in it is made up.
 */

export interface FakePhone {
  id: string;
  display_phone_number: string;
  verified_name: string;
  is_on_biz_app: boolean;
  platform_type: string;
  last_onboarded_time?: string;
}

export class FakeMeta {
  /** Every request, without the version, such as "POST /77/subscribed_apps". */
  calls: string[] = [];
  /** What was asked for with smb_app_data. */
  syncs: string[] = [];
  readonly accounts = new Map<string, { phones: FakePhone[]; subscribed: boolean; otherApps?: string[] }>();
  /** The account each code or token belongs to. A code works once. */
  readonly codes = new Map<string, string>();
  readonly tokens = new Map<string, string>();
  readonly templates = new FakeTemplates();
  /** Our own Meta app. */
  readonly ownAppId = '1';
  /** The Meta app the tokens were made for. It is the one that `subscribed` is about. */
  appId = '1';
  /** What Meta says about sending, for numbers that are not in here: that they can. */
  readonly health = new Map<string, { can_send_message: string; entities?: object[] }>();
  /** Requests whose path contains this get this status instead. */
  broken: { path: string; status: number; code?: number } | null = null;
  /** Answers to requests whose path contains this break off halfway, after status 200. */
  cutOff: string | null = null;
  /** Called before a request is answered, such as "POST /77/subscribed_apps". */
  onRequest: ((call: string) => Promise<unknown> | void) | null = null;
  /** Called after a message is accepted. */
  onSend?: (phoneNumberId: string, message: Record<string, unknown>, id: string) => void;
  /** How many people a day may be written to first, and whose the accounts are. Null: it does not say. */
  tier: string | null = 'TIER_250';
  businessId: string | null = '900';
  /** Customers whose own id is not the number we send to. */
  waIds = new Map<string, string>();
  private server?: Server;
  private serial = 0;

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => void this.answer(req, res));
    await new Promise<void>((done) => this.server!.listen(port, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v27.0`;
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done) ?? done(undefined));
  }

  /** What the popup does: the customer links a phone, and the page gets a code. */
  onboard(wabaId: string, phone: Partial<FakePhone> & { id: string; display_phone_number: string }): string {
    const account = this.accounts.get(wabaId) ?? { phones: [], subscribed: false };
    this.accounts.set(wabaId, account);
    account.phones = account.phones.filter((p) => p.id !== phone.id);
    account.phones.push({
      verified_name: 'Example Shop',
      is_on_biz_app: true,
      platform_type: 'CLOUD_API',
      last_onboarded_time: new Date().toISOString().replace(/\.\d+Z$/, '+0000'),
      ...phone,
    });
    const code = `code-${++this.serial}`;
    this.codes.set(code, wabaId);
    return code;
  }

  /** By account, as Meta writes them. */
  readonly timeZones = new Map<string, string>();

  /** The customer presses "Disconnect Account" in the app: the saved access stops working. */
  endAccess(wabaId: string): void {
    for (const [token, account] of this.tokens) if (account === wabaId) this.tokens.delete(token);
    this.accounts.get(wabaId)!.subscribed = false;
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://meta.test');
    const path = url.pathname.replace(/^\/v[\d.]+/, '');
    this.calls.push(`${req.method} ${path}`);
    await this.onRequest?.(`${req.method} ${path}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (status: number, body: object): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, code: number, error_subcode?: number): void =>
      send(status, { error: { message: 'Refused', type: 'OAuthException', code, error_subcode } });

    if (this.broken && path.includes(this.broken.path)) return refuse(this.broken.status, this.broken.code ?? 1);

    if (this.cutOff && path.includes(this.cutOff)) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 500 });
      res.write('{"is_on_biz_app":tr', () => res.destroy());
      return;
    }

    if (path === '/oauth/access_token') {
      const code = url.searchParams.get('code') ?? '';
      const account = this.codes.get(code);
      if (!account || !url.searchParams.get('client_secret')) return refuse(400, 100, 36009);
      this.codes.delete(code);
      const token = `token-${++this.serial}`;
      this.tokens.set(token, account);
      return send(200, { access_token: token, token_type: 'bearer' });
    }

    if (path === '/debug_token') {
      const token = url.searchParams.get('input_token') ?? '';
      const [viewer] = (url.searchParams.get('access_token') ?? '').split('|');
      if (viewer !== this.ownAppId) return refuse(400, 190);
      if (this.appId !== this.ownAppId) return refuse(400, 100); // Meta only describes an app's own tokens
      return send(200, { data: { app_id: this.appId, is_valid: this.tokens.has(token) } });
    }

    const token = (req.headers.authorization ?? '').replace('Bearer ', '');
    const wabaId = this.tokens.get(token);
    if (!wabaId) return refuse(401, 190);
    const account = this.accounts.get(wabaId)!;
    const [, id, what] = path.split('/');
    if (what === 'phone_numbers' || what === 'subscribed_apps') {
      if (id !== wabaId) return refuse(400, 100, 33);
      if (what === 'phone_numbers') return send(200, { data: account.phones, paging: { cursors: {} } });
      if (req.method === 'GET') {
        const apps = [...(account.subscribed ? [this.appId] : []), ...(account.otherApps ?? [])];
        const about = (id: string) => ({ whatsapp_business_api_data: { id, name: 'Example', link: 'https://example.test' } });
        return send(200, { data: apps.map(about) });
      }
      account.subscribed = req.method === 'POST';
      return send(200, { success: true });
    }
    if (!what && id === wabaId && url.searchParams.get('fields') === 'timezone_id') {
      return send(200, { id, timezone_id: this.timeZones.get(id) ?? '58' }); // Europe/London
    }
    if (what === 'message_templates' && id === wabaId) {
      const sent = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
      const { weak } = this.templates;
      const answer = weak?.token === token ? weak : this.templates.answer(req.method ?? '', id, url.searchParams, sent);
      if (!answer) return void res.destroy();
      return isRefusal(answer) ? refuse(answer.status, answer.code, answer.subcode) : send(200, answer);
    }
    if (!what && id === wabaId) return send(200, { id, ...(this.businessId && { owner_business_info: { name: 'Example', id: this.businessId } }) });
    const phone = account.phones.find((p) => p.id === id);
    if (!phone) return refuse(400, 100, 33);
    if (!what && url.searchParams.get('fields') === 'health_status') {
      return send(200, { id, health_status: this.health.get(id) ?? { can_send_message: 'AVAILABLE', entities: [] } });
    }
    if (!what && url.searchParams.get('fields') === 'whatsapp_business_manager_messaging_limit') {
      return send(200, { id, ...(this.tier && { whatsapp_business_manager_messaging_limit: this.tier }) });
    }
    if (!what) return send(200, { id, is_on_biz_app: phone.is_on_biz_app, platform_type: phone.platform_type });
    if (what === 'media') return send(200, { id: `file-${++this.serial}` }); // a form with a file, not JSON
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
    if (what === 'smb_app_data') {
      this.syncs.push(`${id} ${String(body.sync_type)}`);
      return send(200, { messaging_product: 'whatsapp', request_id: `request-${++this.serial}` });
    }
    if (what === 'messages' || what === 'marketing_messages') {
      const refusal = body.type === 'template' ? this.templates.refusalOf(wabaId, what, body.template as never) : what === 'messages' ? null : 100;
      if (refusal) return refuse(400, refusal);
      const messageId = `wamid.fake.${++this.serial}`;
      const waId = this.waIds.get(String(body.to).replace('+', ''));
      send(200, { messaging_product: 'whatsapp', ...(waId && { contacts: [{ input: body.to, wa_id: waId }] }), messages: [{ id: messageId }] });
      this.onSend?.(id, body, messageId);
      return;
    }
    refuse(400, 100);
  }
}
