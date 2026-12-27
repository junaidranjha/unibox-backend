import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ModuleKind, transpileModule } from 'typescript';
import { firstAnswer, isOpen, nextOpening, openingText, type OpenDay } from './working-hours';

/**
 * The page has these rules too, to show what customers get before anything is saved. Here both answer the same
 * questions. Only possible with the frontend beside this folder.
 */
const PAGE = join(__dirname, '../../../unibox-frontend/src/lib/working-hours.ts');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface Page {
  localTime(zone: string, at: number): string;
  closing(hours: unknown, now: string): string | null;
  nextOpening(hours: unknown, now: string): string | null;
  openingText(hours: unknown, now: string): string;
  firstAnswer(hours: unknown, now: string): string | null;
}

function load(): Page {
  const code = transpileModule(readFileSync(PAGE, 'utf8'), { compilerOptions: { module: ModuleKind.CommonJS } }).outputText;
  const exports = {};
  const alerts = { DAYS, WEEK: [1, 2, 3, 4, 5, 6, 0], shortDay: (d: number) => DAYS[d].slice(0, 3) };
  new Function('exports', 'require', code)(exports, () => alerts);
  return exports as Page;
}

/** The same "random" numbers every time. */
let seed = 7;
const below = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
const time = (): string => `${String(below(24)).padStart(2, '0')}:${below(2) ? '30' : '00'}`;
const day = (d: number): OpenDay => {
  const [from, to, from2, to2] = [time(), time(), time(), time()].sort();
  const hasBreak = below(3) === 0 && from < to && to < from2;
  return { day: d, open: below(4) > 0, from: hasBreak ? from : time(), to: hasBreak ? to : time(), from2: hasBreak ? from2 : null, to2: hasBreak ? to2 : null };
};
const date = (n: number): string => new Date(Date.UTC(2026, 9, 20 + n)).toISOString().slice(0, 10);

(existsSync(PAGE) ? it : it.skip)('the page and the server say the same about any hours', () => {
  const page = load();
  const seen = new Set<string>();
  for (let i = 0; i < 1500; i++) {
    const off = below(12);
    const h = {
      isOn: below(8) > 0,
      timeZone: ['Europe/London', 'Asia/Karachi', 'America/New_York', 'Pacific/Auckland'][below(4)],
      week: [0, 1, 2, 3, 4, 5, 6].map(day),
      daysOff: below(2) ? [{ name: '', from: date(off), to: date(off + below(6)) }] : [],
      welcomeOn: below(3) > 0,
      awayOn: below(3) > 0,
    };
    const stored = h as never as Parameters<typeof firstAnswer>[0];
    const shown = { ...h, welcome: { isOn: h.welcomeOn }, away: { isOn: h.awayOn } };
    const at = new Date(Date.UTC(2026, 9, 20) + below(12 * 1440) * 60_000);
    const now = page.localTime(h.timeZone, at.getTime());
    const [server, there] = [
      [isOpen(stored, at), nextOpening(stored, at), openingText(stored, at), firstAnswer(stored, at)],
      [!h.isOn || page.closing(shown, now) !== null, page.nextOpening(shown, now), page.openingText(shown, now), page.firstAnswer(shown, now)],
    ];
    expect({ h, now, says: there }).toEqual({ h, now, says: server });
    // The next opening, which the page shows for a first message while it is closed, really is one.
    if (h.isOn && server[1]) expect(page.closing(shown, server[1] as string)).not.toBeNull();
    seen.add(String(server[3]));
  }
  expect([...seen].sort()).toEqual(['AWAY', 'WELCOME', 'null']);
});
