/**
 * A printed floor plan's walls, rooms and gaps, from its pixels alone (2026-11-27).
 *
 * The reader (lib/handSketchPrompt.ts) places a printed plan's corners by eye, and on a big plan that is not close enough:
 * the owner's ten-area plan came out with its right half wrong. A printed plan (Encircle, DocuSketch, CubiCasa) draws its
 * walls as thick solid bands, so where they are is in the picture to the pixel. This finds them:
 *
 *  - WALLS: dark pixels, with everything thinner than a wall taken away (writing, dimension lines, door arcs, the thin
 *    double lines of a window, fixtures drawn in outline). What is left are the wall bands; their usual thickness is
 *    measured from the runs across them.
 *  - GAPS: a doorway or a window is a gap in a wall's band, with the band carrying on beyond it in line. A gap with lines
 *    drawn along it (a window's frame, a sliding door's leaves, a door's threshold) is closed whatever its length; a bare
 *    gap only as long as a door, so the open side of a room stays open. Gaps the reader saw a door or window in are closed
 *    too, where the band beyond is too short to find by itself (a door at a corner, an angled wall's stub).
 *  - OUTSIDE: everything reached from the picture's edge without squeezing through a doorway.
 *  - REGIONS: what is left, each space the walls close off: one room, or several rooms open to each other, which the read
 *    then divides (lib/handSketchPlanTrace.ts).
 *
 * Pure and browser-free: given RGB(A) pixels.
 */

export interface PlanImage {
  width: number;
  height: number;
  data: ArrayLike<number>;
  /** 4 for RGBA (a canvas's ImageData), 3 for RGB. */
  channels?: number;
}

/** A pixel this dark (0-255 luminance) or darker may be wall: black, the dark grey of Encircle, DocuSketch's grey fill. */
const DARK = 190;
/** Lighter than this is paper: what is left of a gap with nothing drawn in it. */
const INK = 225;

/** A wall direction: level, plumb, or one of the two 45° slopes. */
export type Orientation = 0 | 1 | 2 | 3;

/**
 * Coordinates along and across a direction. Level: along x, across y. Plumb: along y, across x. Slope down-right ("\"):
 * along x + y, across x - y. Slope up-right ("/"): along x - y, across x + y. On a slope both count 2 per diagonal step.
 */
export function alongAcross(o: Orientation, x: number, y: number): [number, number] {
  if (o === 0) return [x, y];
  if (o === 1) return [y, x];
  if (o === 2) return [x + y, x - y];
  return [x - y, x + y];
}

/** Back from along/across to x, y. */
export function fromAlongAcross(o: Orientation, s: number, c: number): { x: number; y: number } {
  if (o === 0) return { x: s, y: c };
  if (o === 1) return { x: c, y: s };
  if (o === 2) return { x: (s + c) / 2, y: (s - c) / 2 };
  return { x: (s + c) / 2, y: (c - s) / 2 };
}

/** Pixels per unit of along/across: 1 level or plumb, √2/2 on a slope (a diagonal step is √2 long and counts 2). */
export const unitLength = (o: Orientation): number => (o < 2 ? 1 : Math.SQRT1_2);


/** A gap in a wall's band, closed. */
export interface PlanGap {
  o: Orientation;
  /** Its extent along the wall (the middle line's), in along units. */
  s0: number;
  s1: number;
  /** The band across, in across units. */
  c0: number;
  c1: number;
  /** Lines drawn along it: a window, a sliding door, a threshold. */
  lined: boolean;
  /** Its length in pixels. */
  length: number;
}

export interface PlanPixels {
  width: number;
  height: number;
  /** The usual wall thickness, in pixels. */
  thickness: number;
  /** 1 where there is wall (the bands, with the gaps closed). */
  walls: Uint8Array;
  gaps: PlanGap[];
  /** The pixels each gap's closing filled (not wall before). */
  gapPixels: Int32Array[];
  /** Each pixel's region: 0 wall, 1 outside, 2 and up the enclosed spaces. */
  region: Int32Array;
  regionCount: number;
  /** Pixels in each region, by region number. */
  regionArea: number[];
}

/* ── Masks ─────────────────────────────────────────────────────────────────────────────────── */

function luminance(img: PlanImage): Uint8Array {
  const ch = img.channels ?? 4;
  const n = img.width * img.height;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = img.data[i * ch] as number;
    const g = img.data[i * ch + 1] as number;
    const b = img.data[i * ch + 2] as number;
    out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return out;
}

/** Erosion by a [k]×[k] square (k odd): a pixel stays when every pixel within (k - 1) / 2 of it is set. Off the picture is unset. */
export function erode(mask: Uint8Array, w: number, h: number, k: number): Uint8Array {
  const r = (k - 1) >> 1;
  // Rows: a pixel stays when the r either side of it are all set (off the picture counts as unset).
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let run = 0;
    const runs = new Int32Array(w);
    for (let x = 0; x < w; x++) runs[x] = run = mask[row + x] ? run + 1 : 0;
    // runs[x] is how many set pixels end at x; a pixel survives when the run ending at x + r covers x - r.
    for (let x = 0; x < w; x++) {
      const end = x + r;
      tmp[row + x] = end < w && (runs[end] as number) >= k ? 1 : 0;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let run = 0;
    const runs = new Int32Array(h);
    for (let y = 0; y < h; y++) runs[y] = run = tmp[y * w + x] ? run + 1 : 0;
    for (let y = 0; y < h; y++) {
      const end = y + r;
      out[y * w + x] = end < h && (runs[end] as number) >= k ? 1 : 0;
    }
  }
  return out;
}

export function dilate(mask: Uint8Array, w: number, h: number, k: number): Uint8Array {
  const r = (k - 1) >> 1;
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let last = -1e9;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) last = x;
      if (x - last <= r) tmp[row + x] = 1;
    }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) {
      if (mask[row + x]) last = x;
      if (last - x <= r) tmp[row + x] = 1;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) last = y;
      if (y - last <= r) out[y * w + x] = 1;
    }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) last = y;
      if (last - y <= r) out[y * w + x] = 1;
    }
  }
  return out;
}

/** Connected parts (4-neighbours) of [mask]: each pixel's part number (0 = not in the mask), and the count. */
export function components(mask: Uint8Array, w: number, h: number): { label: Int32Array; count: number; area: number[] } {
  const label = new Int32Array(w * h);
  const area: number[] = [0];
  let count = 0;
  const stack = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    count++;
    let top = 0;
    let n = 0;
    stack[top++] = i;
    label[i] = count;
    while (top) {
      const p = stack[--top] as number;
      n++;
      const x = p % w;
      const y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) (label[p - 1] = count), (stack[top++] = p - 1);
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) (label[p + 1] = count), (stack[top++] = p + 1);
      if (y > 0 && mask[p - w] && !label[p - w]) (label[p - w] = count), (stack[top++] = p - w);
      if (y < h - 1 && mask[p + w] && !label[p + w]) (label[p + w] = count), (stack[top++] = p + w);
    }
    area.push(n);
  }
  return { label, count, area };
}

/** The usual wall thickness: the commonest length of the dark runs across the bands, level and plumb. */
function wallThickness(mask: Uint8Array, w: number, h: number): number {
  const most = Math.max(8, Math.round(Math.min(w, h) / 25));
  const hist = new Float64Array(most + 2);
  const count = (len: number) => {
    if (len >= 2 && len <= most) hist[len] = (hist[len] as number) + 1;
  };
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) run++;
      else if (run) count(run), (run = 0);
    }
    if (run) count(run);
  }
  for (let x = 0; x < w; x++) {
    let run = 0;
    for (let y = 0; y < h; y++) {
      if (mask[y * w + x]) run++;
      else if (run) count(run), (run = 0);
    }
    if (run) count(run);
  }
  // Writing makes many runs of 1 to 3; a wall's are its thickness, over and over. The commonest from 3 up, smoothed over
  // its neighbours (a JPEG blurs a band's edge by a pixel), and the weighted middle of that peak.
  let best = 3;
  let bestScore = -1;
  for (let L = 3; L <= most; L++) {
    const s = (hist[L - 1] as number) * 0.5 + (hist[L] as number) + (hist[L + 1] as number) * 0.5;
    if (s > bestScore) [best, bestScore] = [L, s];
  }
  let num = 0;
  let den = 0;
  for (let L = Math.max(2, best - 1); L <= Math.min(most, best + 1); L++) {
    num += L * (hist[L] as number);
    den += hist[L] as number;
  }
  return den ? num / den : best;
}

/* ── Gaps ──────────────────────────────────────────────────────────────────────────────────── */

/** The lines of direction [o] across the picture, in order across: each its across coordinate, the along of its first pixel, and its pixels in order along. */
function eachLine(o: Orientation, w: number, h: number, visit: (c: number, s0: number, pixels: Int32Array) => void): void {
  if (o === 0) {
    for (let y = 0; y < h; y++) visit(y, 0, Int32Array.from({ length: w }, (_, x) => y * w + x));
  } else if (o === 1) {
    for (let x = 0; x < w; x++) visit(x, 0, Int32Array.from({ length: h }, (_, y) => y * w + x));
  } else if (o === 2) {
    // x - y = c, stepping (1, 1): along (x + y) goes up 2 a step.
    for (let c = -(h - 1); c <= w - 1; c++) {
      const x0 = Math.max(0, c);
      const n = Math.min(w - x0, h - (x0 - c));
      visit(c, 2 * x0 - c, Int32Array.from({ length: n }, (_, i) => (x0 - c + i) * w + x0 + i));
    }
  } else {
    // x + y = c, stepping (1, -1): along (x - y) goes up 2 a step.
    for (let c = 0; c <= w + h - 2; c++) {
      const x0 = Math.max(0, c - (h - 1));
      const n = Math.min(w - x0, c - x0 + 1);
      visit(c, 2 * x0 - c, Int32Array.from({ length: n }, (_, i) => (c - x0 - i) * w + x0 + i));
    }
  }
}

interface Span {
  c: number;
  /** Along, of its first and last pixel. */
  s0: number;
  s1: number;
  pixels: Int32Array;
  i0: number;
  i1: number;
}

/** Whether the lines just past [c] (going [dir]) are wall over most of [s0, s1]. */
function besideWall(o: Orientation, walls: Uint8Array, w: number, h: number, s0: number, s1: number, c: number, dir: number): boolean {
  let best = 0;
  for (let k = 0; k < 2; k++) {
    const cc = c + dir * k;
    let n = 0;
    let wall = 0;
    for (let s = Math.ceil(s0); s <= s1; s++) {
      if (o >= 2 && (s + cc) % 2 !== 0) continue;
      const { x, y } = fromAlongAcross(o, s, cc);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      n++;
      if (walls[y * w + x]) wall++;
    }
    if (n) best = Math.max(best, wall / n);
  }
  return best > 0.5;
}

export interface GapLimits {
  /** A gap with lines along it is closed up to this long (pixels): a window, a sliding door. */
  lined: number;
  /** A bare gap is closed up to this long (pixels): a doorway. */
  bare: number;
}

/**
 * The gaps in the wall bands running in direction [o]. On every line that way, each stretch between two runs of wall is
 * a candidate; stretches on neighbouring lines with the same ends make a band. A band about a wall thick, whose ends do
 * not wander, is a gap in a wall: a doorway or a window. Across a room the same stretch runs on for the room's depth, and
 * along a sloping corridor its ends drift, so neither is taken.
 */
function gapsAlong(o: Orientation, walls: Uint8Array, lum: Uint8Array, w: number, h: number, thickness: number, limits: GapLimits): { gap: PlanGap; spans: Span[] }[] {
  const u = unitLength(o);
  const step = o < 2 ? 1 : 2;
  // Neighbouring lines' ends within this (along units) are the same ends.
  const tol = o < 2 ? 1.5 : 2.5;
  const longest = limits.lined / u;
  const chains: Span[][] = [];
  let prev: { span: Span; chain: number }[] = [];
  eachLine(o, w, h, (c, sStart, px) => {
    const here: { span: Span; chain: number }[] = [];
    const taken = new Set<number>();
    let lastWall = -1;
    for (let i = 0; i < px.length; i++) {
      if (!walls[px[i] as number]) continue;
      if (lastWall >= 0 && i - lastWall > 1) {
        const i0 = lastWall + 1;
        const i1 = i - 1;
        const s0 = sStart + i0 * step;
        const s1 = sStart + i1 * step;
        if (s1 - s0 <= longest) {
          const span: Span = { c, s0, s1, pixels: px, i0, i1 };
          let chain = -1;
          let bestD = Infinity;
          for (const p of prev) {
            const d0 = Math.abs(p.span.s0 - s0);
            const d1 = Math.abs(p.span.s1 - s1);
            if (d0 <= tol && d1 <= tol && d0 + d1 < bestD && !taken.has(p.chain)) [chain, bestD] = [p.chain, d0 + d1];
          }
          if (chain < 0) {
            chain = chains.length;
            chains.push([]);
          }
          taken.add(chain);
          (chains[chain] as Span[]).push(span);
          here.push({ span, chain });
        }
      }
      lastWall = i;
    }
    prev = here;
  });

  const out: { gap: PlanGap; spans: Span[] }[] = [];
  for (const spans of chains) {
    const thick = spans.length * u;
    if (thick < 0.5 * thickness || thick > 2.6 * thickness) continue;
    const s0s = spans.map((s) => s.s0).sort((a, b) => a - b);
    const s1s = spans.map((s) => s.s1).sort((a, b) => a - b);
    const drift = Math.max((s0s[s0s.length - 1] as number) - (s0s[0] as number), (s1s[s1s.length - 1] as number) - (s1s[0] as number)) * u;
    if (drift > Math.max(2.5, 0.35 * thickness)) continue;
    const s0 = s0s[Math.floor(s0s.length / 2)] as number;
    const s1 = s1s[Math.floor(s1s.length / 2)] as number;
    const length = (s1 - s0 + step) * u;
    if (length < 2) continue;
    // A gap in a wall has room or outside on either side of it. Wall running alongside is a nook between two walls.
    const cFirst = (spans[0] as Span).c;
    const cLast = (spans[spans.length - 1] as Span).c;
    if (besideWall(o, walls, w, h, s0, s1, cFirst - 1, -1) || besideWall(o, walls, w, h, s0, s1, cLast + 1, 1)) continue;
    // Lined: a line drawn along the gap, one line of pixels (or two side by side, a JPEG's blur) inked nearly all the way:
    // a window's frame, a sliding door's leaves, a threshold. Writing crossing a band inks it here and there.
    const inked = spans.map((sp) => {
      const set = new Set<number>();
      for (let i = sp.i0; i <= sp.i1; i++) if ((lum[sp.pixels[i] as number] as number) < INK) set.add(Math.floor((sp.s0 + (i - sp.i0) * step) / step));
      return set;
    });
    let best = 0;
    const from = Math.floor(s0 / step);
    const to = Math.floor(s1 / step);
    for (let li = 0; li < inked.length; li++) {
      const here = inked[li] as Set<number>;
      const next = inked[li + 1] ?? here;
      let n = 0;
      for (let s = from; s <= to; s++) if (here.has(s) || next.has(s)) n++;
      best = Math.max(best, n / (to - from + 1));
    }
    const isLined = best >= 0.75;
    if (length > (isLined ? limits.lined : limits.bare)) continue;
    out.push({ gap: { o, s0, s1, c0: (spans[0] as Span).c, c1: (spans[spans.length - 1] as Span).c, lined: isLined, length }, spans });
  }
  return out;
}

/* ── Outside and regions ───────────────────────────────────────────────────────────────────── */

/**
 * Everything outside the building: reached from the picture's edge by a square [reach] across, then grown back to the
 * walls. A doorway left open narrower than [reach] keeps it out of the room behind.
 */
function outsideOf(walls: Uint8Array, w: number, h: number, reach: number): Uint8Array {
  const k = Math.max(1, Math.round(reach)) | 1;
  // Free space that a [k] square fits in.
  const grown = dilate(walls, w, h, k);
  const out = new Uint8Array(w * h);
  const stack: number[] = [];
  const seed = (p: number) => {
    if (!grown[p] && !out[p]) (out[p] = 1), stack.push(p);
  };
  for (let x = 0; x < w; x++) seed(x), seed((h - 1) * w + x);
  for (let y = 0; y < h; y++) seed(y * w), seed(y * w + w - 1);
  while (stack.length) {
    const p = stack.pop() as number;
    const x = p % w;
    if (x > 0) seed(p - 1);
    if (x < w - 1) seed(p + 1);
    if (p >= w) seed(p - w);
    if (p < w * (h - 1)) seed(p + w);
  }
  // A plan drawn so close to the picture's edge that no square fits there: the free space touching the edge instead.
  if (!out.some((v) => v === 1)) {
    const edge = components(
      walls.map((v) => (v ? 0 : 1)),
      w,
      h,
    );
    const touches = new Set<number>();
    for (let x = 0; x < w; x++) touches.add(edge.label[x] as number), touches.add(edge.label[(h - 1) * w + x] as number);
    for (let y = 0; y < h; y++) touches.add(edge.label[y * w] as number), touches.add(edge.label[y * w + w - 1] as number);
    touches.delete(0);
    for (let i = 0; i < w * h; i++) if (touches.has(edge.label[i] as number)) out[i] = 1;
    return out;
  }
  // Grown back by as much, within the free space: the strip along the outside of the walls.
  const back = dilate(out, w, h, k + 2);
  for (let i = 0; i < w * h; i++) if (back[i] && !walls[i]) out[i] = 1;
  return out;
}

export interface TraceOptions {
  /** The scale, roughly, from the reader's numbers: inches a pixel. Sets how long a doorway and a window may be. */
  inchesPerPixel: number;
}

/** The walls, gaps, outside and regions of a printed plan. */
export function planPixels(img: PlanImage, opts: TraceOptions): PlanPixels {
  const { width: w, height: h } = img;
  const lum = luminance(img);
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) dark[i] = (lum[i] as number) < DARK ? 1 : 0;
  // Thinner than a wall goes. The square that takes it away is a little wider than the writing's strokes (the commonest
  // dark run, as writing usually outnumbers walls), and never so wide as to eat into a wall or a window's corner post.
  const stroke = wallThickness(dark, w, h);
  const firstWalls = dilate(erode(dark, w, h, 3), w, h, 3);
  let thickness = wallThickness(firstWalls, w, h);
  const strokeIsWall = stroke >= 0.6 * thickness;
  const k = Math.min(Math.max(3, 2 * Math.round(0.65 * (strokeIsWall ? 2 : stroke)) + 1), Math.max(3, 2 * Math.floor(0.3 * thickness) + 1));
  const walls = k === 3 ? firstWalls : dilate(erode(dark, w, h, k), w, h, k);
  if (k !== 3) thickness = wallThickness(walls, w, h);
  // Specks left over (a dot) are not walls; nor is a small blob standing alone on the paper (a bold letter, enlarged). A
  // small blob joined to the walls by drawn lines stays: a corner post between two windows, a door's stop.
  {
    const parts = components(walls, w, h);
    const ink = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) ink[i] = (lum[i] as number) < INK ? 1 : 0;
    const inkParts = components(ink, w, h);
    const bigArea = 6 * thickness * thickness;
    const reachesWall = new Uint8Array(inkParts.count + 1);
    for (let i = 0; i < w * h; i++) if (parts.label[i] && (parts.area[parts.label[i] as number] as number) >= bigArea) reachesWall[inkParts.label[i] as number] = 1;
    const minArea = 0.8 * thickness * thickness;
    for (let i = 0; i < w * h; i++) {
      const part = parts.label[i] as number;
      if (!part) continue;
      const a = parts.area[part] as number;
      if (a < minArea || (a < bigArea && !reachesWall[inkParts.label[i] as number])) walls[i] = 0;
    }
  }
  const px = 1 / opts.inchesPerPixel;
  const limits = { lined: 20 * 12 * px, bare: 6 * 12 * px };
  const candidates: { gap: PlanGap; spans: Span[] }[] = [];
  for (const o of [0, 1, 2, 3] as Orientation[]) candidates.push(...gapsAlong(o, walls, lum, w, h, thickness, limits));
  const found = candidates;
  const closed = walls.slice();
  const gapPixels = found.map(({ spans }) => {
    const filled: number[] = [];
    for (const sp of spans)
      for (let i = sp.i0; i <= sp.i1; i++) {
        const p = sp.pixels[i] as number;
        if (!closed[p]) filled.push(p);
        closed[p] = 1;
      }
    return Int32Array.from(filled);
  });

  const outside = outsideOf(closed, w, h, 24 * px);
  const free = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) free[i] = !closed[i] && !outside[i] ? 1 : 0;
  const parts = components(free, w, h);
  const region = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) region[i] = closed[i] ? 0 : outside[i] ? 1 : (parts.label[i] as number) + 1;
  return { width: w, height: h, thickness, walls: closed, gaps: found.map((f) => f.gap), gapPixels, region, regionCount: parts.count + 2, regionArea: [0, 0, ...parts.area.slice(1)] };
}
