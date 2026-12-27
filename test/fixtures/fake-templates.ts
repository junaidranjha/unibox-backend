export interface FakeTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  correct_category?: string;
  rejected_reason: string;
  components: Array<Record<string, unknown> & { type: string; text?: string }>;
}

type Refusal = { status: number; code: number; subcode?: number };

/** The part of the made-up Meta that keeps templates. Refuses what Meta refuses for certain. */
export class FakeTemplates {
  /** By business account. */
  readonly lists = new Map<string, FakeTemplate[]>();
  /** What happens to the next requests that change something: refused, or done but without an answer. */
  next: Refusal | 'lost' | 'never arrived' | null = null;
  /** The category Meta gives a new template, whatever was asked for. */
  category: string | null = null;
  /** An access token without the right to see or change them, and what Meta says to it. */
  weak: (Refusal & { token: string }) | null = null;
  /** Requests to delete this template get no answer, and do nothing. */
  silentAbout: string | null = null;
  pageSize = 100;
  private serial = Date.now();

  of(wabaId: string): FakeTemplate[] {
    const list = this.lists.get(wabaId) ?? [];
    this.lists.set(wabaId, list);
    return list;
  }

  /** The body to answer with, a refusal, or null for no answer. */
  answer(method: string, wabaId: string, query: URLSearchParams, body: Record<string, unknown>): object | Refusal | null {
    const list = this.of(wabaId);
    if (method === 'GET') {
      const from = Number(query.get('after') ?? 0);
      const to = from + this.pageSize;
      const more = to < list.length;
      return { data: list.slice(from, to), paging: { cursors: { after: String(to) }, ...(more && { next: 'https://meta.test/next' }) } };
    }
    if (method === 'DELETE' && this.silentAbout === query.get('hsm_id')) return null;
    const { next } = this;
    this.next = null;
    if (next === 'never arrived') return null;
    if (next && next !== 'lost') return next;
    const done = method === 'DELETE' ? this.remove(list, query) : this.create(list, body);
    return next === 'lost' ? null : done;
  }

  /** The code with which Meta refuses to send one, or null. */
  refusalOf(wabaId: string, address: string, sent: { name: string; language?: { code: string }; components?: Array<{ type: string; parameters?: Array<{ type: string; text?: string }> }> }): number | null {
    const template = this.of(wabaId).find((t) => t.name === sent.name && t.language === sent.language?.code);
    if (!template) return 132001;
    if (template.status === 'PAUSED') return 132015;
    if (template.status === 'DISABLED') return 132016;
    if (template.status !== 'APPROVED') return 132001;
    if (address === 'marketing_messages' && template.category !== 'MARKETING') return 131055;
    const given = sent.components?.find((c) => c.type === 'body')?.parameters ?? [];
    const blanks = template.components.find((c) => c.type === 'BODY')?.text?.match(/\{\{\d+\}\}/g) ?? [];
    if (given.length !== blanks.length) return 132000;
    return given.some((p) => p.type !== 'text' || !p.text || /[\n\t]| {4}/.test(p.text)) ? 132018 : null;
  }

  private create(list: FakeTemplate[], body: Record<string, unknown>): object {
    const { name, language, category, components } = body as unknown as FakeTemplate;
    const refuse = (subcode: number): Refusal => ({ status: 400, code: 100, subcode });
    const text = components.find((c) => c.type === 'BODY')?.text ?? '';
    const blanks = text.match(/\{\{\d+\}\}/g) ?? [];
    const example = components.find((c) => c.type === 'BODY')?.example as { body_text?: string[][] } | undefined;
    if (!/^[a-z0-9_]{1,512}$/.test(name) || blanks.length !== (example?.body_text?.[0]?.length ?? 0)) return refuse(2388072);
    if (/^\{\{|\}\}$/.test(text)) return refuse(2388299);
    if (list.some((t) => t.name === name && t.language === language)) return refuse(2388024);
    const template: FakeTemplate = {
      id: String(++this.serial), name, language, components, category: this.category ?? category, status: 'PENDING', rejected_reason: 'NONE',
    };
    list.push(template);
    return { id: template.id, status: template.status, category: template.category };
  }

  private remove(list: FakeTemplate[], query: URLSearchParams): object {
    const i = list.findIndex((t) => t.id === query.get('hsm_id') && t.name === query.get('name'));
    if (i < 0 || list[i].status === 'DISABLED') return { status: 400, code: 100, subcode: 2593002 };
    list.splice(i, 1);
    return { success: true };
  }
}

/** Meta's event about a template: a status by default, a category with `previous` or `correct`. */
export function templateEvent(
  wabaId: string,
  { id, name, category }: Pick<FakeTemplate, 'id' | 'name' | 'category'>,
  field: 'message_template_status_update' | 'template_category_update',
  value: Record<string, unknown>,
  time = Math.floor(Date.now() / 1000),
): object {
  const about = { message_template_id: Number(id), message_template_name: name, message_template_language: 'en-US' };
  const more = field === 'template_category_update' ? { new_category: category } : { reason: 'NONE' };
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: wabaId, time, changes: [{ field, value: { ...about, ...more, ...value } }] }],
  };
}

export const isRefusal = (answer: object): answer is Refusal => 'code' in answer && 'status' in answer;
