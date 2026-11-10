/**
 * Dev-only placeholder "QR" generator for UNOFFICIAL_GATEWAY_STUB mode.
 *
 * Produces a QR-looking SVG (finder squares + a seeded module grid) as a base64 data URL so the
 * connect dialog can render it with a plain <img>. It is NOT a scannable WhatsApp code — it exists
 * only to exercise the QR UI without a real gateway.
 */

const MODULES = 25; // grid size
const CELL = 8; // px per module
const QUIET = 2; // quiet-zone modules
const DIM = (MODULES + QUIET * 2) * CELL;

/** Deterministic PRNG (mulberry32) seeded from the string, so each poll's seed gives a stable grid. */
function seeded(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 7x7 finder square (like a real QR's corner markers) at module (mx,my). */
function finder(mx: number, my: number): string {
  const x = (mx + QUIET) * CELL;
  const y = (my + QUIET) * CELL;
  return (
    `<rect x="${x}" y="${y}" width="${7 * CELL}" height="${7 * CELL}" fill="#000"/>` +
    `<rect x="${x + CELL}" y="${y + CELL}" width="${5 * CELL}" height="${5 * CELL}" fill="#fff"/>` +
    `<rect x="${x + 2 * CELL}" y="${y + 2 * CELL}" width="${3 * CELL}" height="${3 * CELL}" fill="#000"/>`
  );
}

function inFinder(c: number, r: number): boolean {
  const top = r < 8;
  const bottom = r >= MODULES - 8;
  const left = c < 8;
  const right = c >= MODULES - 8;
  return (top && left) || (top && right) || (bottom && left);
}

export function buildStubQr(seed: string): string {
  const rand = seeded(seed);
  let cells = '';
  for (let r = 0; r < MODULES; r++) {
    for (let c = 0; c < MODULES; c++) {
      if (inFinder(c, r)) continue;
      if (rand() > 0.5) {
        const x = (c + QUIET) * CELL;
        const y = (r + QUIET) * CELL;
        cells += `<rect x="${x}" y="${y}" width="${CELL}" height="${CELL}" fill="#000"/>`;
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${DIM}" height="${DIM}" viewBox="0 0 ${DIM} ${DIM}">` +
    `<rect width="${DIM}" height="${DIM}" fill="#fff"/>` +
    cells +
    finder(0, 0) +
    finder(MODULES - 7, 0) +
    finder(0, MODULES - 7) +
    `</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
