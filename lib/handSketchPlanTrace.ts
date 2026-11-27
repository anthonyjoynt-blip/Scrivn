/**
 * A printed plan traced from its pixels, with the reader supplying only names, numbers and room sizes (2026-11-27).
 *
 * The reader's corners on a printed plan are by eye: close on a small plan, wrong by feet on a big one (the owner's
 * ten-area plan came out with its right half wrong, and he pays for every read). So the walls come from the picture
 * (lib/handSketchPlanPixels.ts finds the wall bands and the spaces they close off), and the read is used for what only
 * reading gives:
 *  - which space is which room: each read room's outline, roughly placed, lands mostly in one space;
 *  - where open-plan rooms divide (a kitchen open to a dining area): the read's dividing lines, moved onto the line of a
 *    wall the plan draws, and onto the one that makes each room its written size where the plan writes sizes;
 *  - the scale: the numbers written along walls, and the sizes written in rooms ("Bedroom 12'6" x 13'0""), against the
 *    traced walls they belong to;
 *  - doors, their swings, fixtures and stairs, moved onto the traced wall they were read on.
 * The result is a read like any other (its corners in the picture's pixels), marked `traced` with its scale, which the
 * build (lib/handSketch.ts) takes as it stands: each room at its inside faces, nothing asked.
 *
 * Pure and browser-free.
 */
import { parseLength, parseSize, type DrawnOpening, type DrawnPoint, type DrawnRoom, type HandSketchRead } from "./handSketch";
import { components, dilate, erode, fromAlongAcross, planPixels, type PlanImage, type PlanPixels } from "./handSketchPlanPixels";

/* ── Geometry helpers ──────────────────────────────────────────────────────────────────────── */

type P = DrawnPoint;

/** Rasterises [poly] (even-odd) over a [w]×[h] grid of pixel centres, calling [hit] for each pixel inside. */
function fillPolygon(poly: P[], w: number, h: number, hit: (p: number) => void): void {
  if (poly.length < 3) return;
  const ys = poly.map((p) => p.y);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(...ys)));
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5;
    const xs: number[] = [];
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i] as P;
      const b = poly[j] as P;
      if (a.y > cy !== b.y > cy) xs.push(a.x + ((cy - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil((xs[k] as number) - 0.5));
      const xb = Math.min(w - 1, Math.floor((xs[k + 1] as number) - 0.5));
      for (let x = xa; x <= xb; x++) hit(y * w + x);
    }
  }
}

const area = (poly: P[]) => poly.reduce((s, a, i) => s + a.x * (poly[(i + 1) % poly.length] as P).y - (poly[(i + 1) % poly.length] as P).x * a.y, 0) / 2;

/** Direction class of a segment: 0 level, 1 plumb, 2 "\" slope, 3 "/" slope, or -1 none of them (within 12°). */
function dirClass(a: P, b: P): number {
  const ang = ((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + 180) % 180;
  const near = (t: number) => Math.min(Math.abs(ang - t), 180 - Math.abs(ang - t)) <= 12;
  if (near(0)) return 0;
  if (near(90)) return 1;
  if (near(45)) return 2;
  if (near(135)) return 3;
  return -1;
}

/** The across coordinate of a line of [cls] through [p]: y level, x plumb, x - y on "\", x + y on "/". */
function acrossOf(cls: number, p: P): number {
  return cls === 0 ? p.y : cls === 1 ? p.x : cls === 2 ? p.x - p.y : p.x + p.y;
}

/** Where two lines meet, each given by a class and an across value; null when parallel. */
function meet(c1: number, v1: number, c2: number, v2: number): P | null {
  // Each line as n·p = d.
  const n = (c: number, v: number): [number, number, number] =>
    c === 0 ? [0, 1, v] : c === 1 ? [1, 0, v] : c === 2 ? [1, -1, v] : [1, 1, v];
  const [a1, b1, d1] = n(c1, v1);
  const [a2, b2, d2] = n(c2, v2);
  const det = a1 * b2 - a2 * b1;
  if (Math.abs(det) < 1e-9) return null;
  return { x: (d1 * b2 - d2 * b1) / det, y: (a1 * d2 - a2 * d1) / det };
}

/* ── Outline of a set of pixels ────────────────────────────────────────────────────────────── */

/** The outer boundary of the pixels where [inSet], along the pixels' edges, clockwise on screen; holes ignored. */
function boundary(inSet: (x: number, y: number) => boolean, x0: number, y0: number): P[] {
  // Heading E 0, S 1, W 2, N 3. At a vertex, the two pixels ahead: the one on the left and the one on the right.
  const ahead = (d: number, x: number, y: number): [[number, number], [number, number]] =>
    d === 0 ? [[x, y - 1], [x, y]] : d === 1 ? [[x, y], [x - 1, y]] : d === 2 ? [[x - 1, y], [x - 1, y - 1]] : [[x - 1, y - 1], [x, y - 1]];
  const move = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ] as const;
  const out: P[] = [];
  let x = x0;
  let y = y0;
  let d = 0;
  for (let steps = 0; steps < 4_000_000; steps++) {
    const [[lx, ly], [rx, ry]] = ahead(d, x, y);
    let nd: number;
    if (inSet(lx, ly)) nd = (d + 3) % 4;
    else if (inSet(rx, ry)) nd = d;
    else nd = (d + 1) % 4;
    // Round to the start, setting off the way it first did.
    if (steps > 0 && x === x0 && y === y0 && nd === 0) break;
    if (nd !== d || out.length === 0) out.push({ x, y });
    d = nd;
    x += (move[d] as readonly [number, number])[0];
    y += (move[d] as readonly [number, number])[1];
  }
  return out;
}

/** Douglas-Peucker on a closed polygon: the indices kept. */
function simplifyClosed(pts: P[], eps: number): number[] {
  const n = pts.length;
  if (n < 4) return pts.map((_, i) => i);
  // Split at the two points farthest apart, then simplify each half.
  let far = 0;
  let best = -1;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot((pts[i] as P).x - (pts[0] as P).x, (pts[i] as P).y - (pts[0] as P).y);
    if (d > best) [best, far] = [d, i];
  }
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[far] = 1;
  const rec = (i: number, j: number) => {
    // Points strictly between i and j, going forward (wrapping).
    const a = pts[i] as P;
    const b = pts[j % n] as P;
    const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    let worst = -1;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const p = pts[k % n] as P;
      const d = Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / L;
      if (d > worst) [worst, at] = [d, k];
    }
    if (worst > eps && at > 0) {
      keep[at % n] = 1;
      rec(i, at);
      rec(at, j);
    }
  };
  rec(0, far);
  rec(far, n);
  return [...keep.keys()].filter((i) => keep[i]);
}

interface Edge {
  cls: number;
  /** For a classed edge, its line's across value; for an unclassed one, its two ends. */
  v: number;
  a: P;
  b: P;
  len: number;
}

/**
 * A room's outline from its pixels: the boundary, straightened into level, plumb and 45° walls at their median line,
 * steps shallower than [minStep] pixels taken out (a JPEG's wobble, a door's leaf drawn a little back in its wall), a few
 * edges shorter than [shortLen] where two walls meet taken as their corner.
 */
export function outlineOf(mask: Uint8Array, w: number, h: number, minStep: number, shortLen = 2.7 * minStep): P[] | null {
  let start = -1;
  for (let i = 0; i < w * h; i++)
    if (mask[i]) {
      start = i;
      break;
    }
  if (start < 0) return null;
  const inSet = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1;
  const raw = boundary(inSet, start % w, Math.floor(start / w));
  if (raw.length < 4) return null;
  // Dense points along the boundary (every pixel edge), for fitting each wall's line.
  const dense: P[] = [];
  raw.forEach((p, i) => {
    const q = raw[(i + 1) % raw.length] as P;
    const n = Math.max(Math.abs(q.x - p.x), Math.abs(q.y - p.y));
    for (let k = 0; k < n; k++) dense.push({ x: p.x + ((q.x - p.x) * k) / n, y: p.y + ((q.y - p.y) * k) / n });
  });
  const keep = simplifyClosed(dense, Math.max(1.2, minStep * 0.45));
  let edges: Edge[] = [];
  for (let k = 0; k < keep.length; k++) {
    const i = keep[k] as number;
    const j = keep[(k + 1) % keep.length] as number;
    const a = dense[i] as P;
    const b = dense[j] as P;
    const cls = dirClass(a, b);
    let v = 0;
    if (cls >= 0) {
      // The median line of the boundary points this edge covers (not its two ends, which sit on a staircase's step).
      const vals: number[] = [];
      for (let m = i; m !== j; m = (m + 1) % dense.length) vals.push(acrossOf(cls, dense[m] as P));
      vals.sort((p, q) => p - q);
      v = vals[Math.floor(vals.length / 2)] as number;
    }
    edges.push({ cls, v, a, b, len: Math.hypot(b.x - a.x, b.y - a.y) });
  }
  // Edges of the same class in a row are one wall; a short jog between two walls in line is a jamb, not a wall; a few
  // short edges where two walls meet (a corner a pixel or two off, a door's stop) are that corner.
  const sameWay = (e: Edge, f: Edge) => (e.b.x - e.a.x) * (f.b.x - f.a.x) + (e.b.y - e.a.y) * (f.b.y - f.a.y) > 0;
  const joined = (e: Edge, f: Edge): Edge => ({ cls: e.cls, v: e.len >= f.len ? e.v : f.v, a: e.a, b: f.b, len: e.len + f.len });
  // How far apart two parallel walls' lines are, in pixels across them (a slope's across value counts √2 a pixel), and
  // how far is still one wall: a slope's stepped pixels wobble a little more.
  const apart = (e: Edge, f: Edge) => Math.abs(e.v - f.v) * (e.cls >= 2 ? Math.SQRT1_2 : 1);
  const oneWall = (e: Edge, f: Edge) => apart(e, f) <= (e.cls >= 2 ? 1.5 : 1) * minStep;
  for (let guard = 0; guard < 200 && edges.length > 3; guard++) {
    const n = edges.length;
    let next: Edge[] | null = null;
    for (let k = 0; k < n && !next; k++) {
      const e = edges[k] as Edge;
      const f = edges[(k + 1) % n] as Edge;
      if (e.cls >= 0 && e.cls === f.cls && sameWay(e, f) && oneWall(e, f)) {
        next = edges.map((x, i) => (i === k ? joined(e, f) : x)).filter((_, i) => i !== (k + 1) % n);
      }
    }
    // A strip of floor folded back along a wall (squeezed between a door's leaf and the wall): a side running back the
    // way its neighbour-but-one came, a few pixels from it, with a short step between. The shorter of the two goes.
    for (let k = 0; k < n && !next; k++) {
      const e1 = edges[k] as Edge;
      const e2 = edges[(k + 1) % n] as Edge;
      const e3 = edges[(k + 2) % n] as Edge;
      if (e1.cls < 0 || e1.cls !== e3.cls || sameWay(e1, e3) || e2.len > shortLen) continue;
      if (apart(e1, e3) > 2 * minStep) continue;
      const gone = e1.len <= e3.len ? k : (k + 2) % n;
      if ((edges[gone] as Edge).len > 3 * shortLen) continue;
      next = edges.filter((_, i) => i !== gone && i !== (k + 1) % n);
    }
    // A notch of a few tiny edges between two pieces of one wall on one line (hatching touching an angled wall, a JPEG's
    // step): the pieces are one wall, whatever their length.
    const tiny = 1.6 * minStep;
    for (let k = 0; k < n && !next; k++) {
      const A = edges[k] as Edge;
      if (A.cls < 0 || A.len <= tiny) continue;
      let m = 1;
      let run = 0;
      while (m < n && (edges[(k + m) % n] as Edge).len <= tiny) run += (edges[(k + m++) % n] as Edge).len;
      if (m === 1 || m >= n - 1 || run > 3 * minStep) continue;
      const B = edges[(k + m) % n] as Edge;
      if (B.cls !== A.cls || !sameWay(A, B) || !oneWall(A, B)) continue;
      const drop = new Set(Array.from({ length: m }, (_, i) => (k + 1 + i) % n));
      next = edges.map((x, i) => (i === k ? joined(A, B) : x)).filter((_, i) => !drop.has(i));
    }
    for (let k = 0; k < n && !next; k++) {
      const A = edges[k] as Edge;
      if (A.cls < 0 || A.len < shortLen) continue;
      let m = 1;
      let run = 0;
      while (m < n && (edges[(k + m) % n] as Edge).len < shortLen) run += (edges[(k + m++) % n] as Edge).len;
      if (m === 1 || m >= n - 1 || run > 4 * shortLen) continue;
      const B = edges[(k + m) % n] as Edge;
      if (B.cls < 0) continue;
      const drop = new Set(Array.from({ length: m - 1 }, (_, i) => (k + 1 + i) % n));
      if (A.cls === B.cls) {
        if (!sameWay(A, B) || !oneWall(A, B)) continue;
        drop.add((k + m) % n);
        next = edges.map((x, i) => (i === k ? joined(A, B) : x)).filter((_, i) => !drop.has(i));
      } else {
        const at = meet(A.cls, A.v, B.cls, B.v);
        const mid = (edges[(k + 1) % n] as Edge).a;
        if (!at || Math.hypot(at.x - mid.x, at.y - mid.y) > 2 * shortLen) continue;
        next = edges.filter((_, i) => !drop.has(i));
      }
    }
    if (!next) break;
    edges = next;
  }
  // Corners: where each wall meets the next. A short side whose two corners come out the wrong way round (its
  // neighbours' lines cross before it starts: a door's stop folded back) is no side; its neighbours meet instead.
  const cornersOf = (es: Edge[]): P[] =>
    es.map((e, k) => {
      const f = es[(k + 1) % es.length] as Edge;
      const m = e.cls >= 0 && f.cls >= 0 ? meet(e.cls, e.v, f.cls, f.v) : null;
      return m ?? { x: (e.b.x + f.a.x) / 2, y: (e.b.y + f.a.y) / 2 };
    });
  let out = cornersOf(edges);
  for (let guard = 0; guard < 50 && edges.length > 3; guard++) {
    const n = edges.length;
    let worst = -1;
    for (let k = 0; k < n; k++) {
      const e = edges[k] as Edge;
      const from = out[(k - 1 + n) % n] as P;
      const to = out[k] as P;
      const along = (to.x - from.x) * (e.b.x - e.a.x) + (to.y - from.y) * (e.b.y - e.a.y);
      if (along < 0 && e.len < shortLen && (worst < 0 || e.len < (edges[worst] as Edge).len)) worst = k;
    }
    if (worst < 0) break;
    edges = edges.filter((_, i) => i !== worst);
    out = cornersOf(edges);
  }
  // No corner twice in a row, and none where the outline runs straight on (a side of no length left between two in line).
  for (let changed = true; changed && out.length > 3; ) {
    changed = false;
    for (let i = 0; i < out.length && out.length > 3; i++) {
      const a = out[(i - 1 + out.length) % out.length] as P;
      const p = out[i] as P;
      const b = out[(i + 1) % out.length] as P;
      const same = Math.hypot(p.x - a.x, p.y - a.y) < 0.5;
      const straight = Math.abs((p.x - a.x) * (b.y - p.y) - (p.y - a.y) * (b.x - p.x)) < 0.5 * Math.hypot(b.x - a.x, b.y - a.y) && (p.x - a.x) * (b.x - p.x) + (p.y - a.y) * (b.y - p.y) >= 0;
      if (same || straight) {
        out.splice(i, 1);
        changed = true;
        i--;
      }
    }
  }
  return out.length >= 3 ? out : null;
}

/* ── Sizes written in rooms ────────────────────────────────────────────────────────────────── */

/** A room's written size, as [first, second] inches: from its own `size`, or a line the reader set aside that names it. */
export function writtenRoomSize(room: DrawnRoom, ignored: string[]): [number, number] | null {
  const fromText = (t: string | null | undefined): [number, number] | null => {
    if (!t) return null;
    const [a, b] = parseSize(t);
    return a !== null && b !== null ? [a, b] : null;
  };
  const own = fromText(room.size);
  if (own) return own;
  const name = room.name?.trim().toLowerCase();
  if (!name) return null;
  for (const line of ignored) {
    const l = line.trim();
    if (!l.toLowerCase().startsWith(name)) continue;
    const rest = l.slice(name.length);
    // The size straight after the name ("Hall 1 8'2\" x 4'10\""), not more of another name ("Hall" in "Hall 1 ...").
    if (!/^\s+\d+(?:\.\d+)?\s*['’′"”]/.test(rest)) continue;
    const got = fromText(rest);
    if (got) return got;
  }
  return null;
}

/* ── The trace ─────────────────────────────────────────────────────────────────────────────── */

export interface PlanTrace {
  read: HandSketchRead;
  /** Inches a pixel of the picture. */
  inchesPerPixel: number;
  /** Each traced room's size (its outline's extent, inches) against its written one, for checking. */
  sizes: { room: number; name: string; width: number; depth: number; written: [number, number] | null }[];
  /** What could not be traced from the pixels and was left as read. */
  notes: string[];
}

/** Inches a pixel from the read's own corners and numbers (the reader's placing, so only roughly): or null. */
function roughScale(read: HandSketchRead): number | null {
  const ratios: number[] = [];
  read.rooms.forEach((room) =>
    room.walls.forEach((wall, i) => {
      const L = parseLength(wall.length);
      if (L === null) return;
      const a = room.corners[i] as P;
      const b = room.corners[(i + 1) % room.corners.length] as P;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > 0) ratios.push(L / d);
    }),
  );
  read.rooms.forEach((room) => {
    const size = writtenRoomSize(room, read.ignored ?? []);
    if (!size) return;
    const xs = room.corners.map((c) => c.x);
    const ys = room.corners.map((c) => c.y);
    const bw = Math.max(...xs) - Math.min(...xs);
    const bh = Math.max(...ys) - Math.min(...ys);
    if (bw > 0 && bh > 0) ratios.push(Math.sqrt((size[0] * size[1]) / (bw * bh)));
  });
  if (ratios.length === 0) return null;
  ratios.sort((p, q) => p - q);
  return ratios[Math.floor(ratios.length / 2)] as number;
}

/** Inches a pixel from pairs of (inches written, pixels traced): the middle ratio, then the pairs within 3% of it pooled. */
function fitScale(pairs: { inches: number; px: number }[]): number | null {
  const good = pairs.filter((p) => p.px > 0 && p.inches > 0);
  if (good.length === 0) return null;
  const ratios = good.map((p) => p.inches / p.px).sort((a, b) => a - b);
  const mid = ratios[Math.floor(ratios.length / 2)] as number;
  const near = good.filter((p) => Math.abs(p.inches / p.px - mid) <= 0.03 * mid);
  const inches = near.reduce((s, p) => s + p.inches, 0);
  const px = near.reduce((s, p) => s + p.px, 0);
  return px > 0 ? inches / px : mid;
}

/** The extent of [poly] level and plumb, in pixels. */
function extent(poly: P[]): { w: number; h: number } {
  const xs = poly.map((c) => c.x);
  const ys = poly.map((c) => c.y);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** How far a traced extent (pixels, at [scale]) is from a written size, either way round: inches. */
function sizeError(e: { w: number; h: number }, size: [number, number], scale: number): number {
  const W = e.w * scale;
  const H = e.h * scale;
  return Math.min(Math.abs(size[0] - W) + Math.abs(size[1] - H), Math.abs(size[0] - H) + Math.abs(size[1] - W));
}

/** A wall line in the plan: a class (level, plumb, "\", "/") and its across value. */
interface Line {
  cls: number;
  v: number;
}

/** A classed edge of an outline: its line, its two ends, and which way is out of the room (+1 or -1 across). */
interface OutEdge extends Line {
  a: P;
  b: P;
  len: number;
  out: number;
}

/** The classed edges of a clockwise (on screen) outline, each with the side the room is not on. */
function classedEdges(poly: P[]): OutEdge[] {
  const out: OutEdge[] = [];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length] as P;
    const cls = dirClass(a, b);
    if (cls < 0) return;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len === 0) return;
    // Outward, for a clockwise outline on screen, is to the left of travel: (dy, -dx).
    const nx = (b.y - a.y) / len;
    const ny = -(b.x - a.x) / len;
    const dAcross = cls === 0 ? ny : cls === 1 ? nx : cls === 2 ? nx - ny : nx + ny;
    out.push({ cls, v: (acrossOf(cls, a) + acrossOf(cls, b)) / 2, a, b, len, out: Math.sign(dAcross) || 1 });
  });
  return out;
}

/** A clockwise-on-screen copy of [poly]. */
const clockwise = (poly: P[]): P[] => (area(poly) < 0 ? [...poly].reverse() : poly);

/**
 * The read traced onto the picture's pixels: rooms where the plan's walls are, at the scale its numbers give. Null when
 * the picture does not give rooms for the read (no wall bands found, no numbers to scale by): the read is then built as
 * it stands.
 */
export function tracePlan(read: HandSketchRead, img: PlanImage): PlanTrace | null {
  const scale0 = roughScale(read);
  if (!scale0 || read.rooms.length === 0) return null;
  const pix = planPixels(img, { inchesPerPixel: scale0 });
  const { width: w, height: h } = pix;
  const t = pix.thickness;
  if (!(t >= 2)) return null;
  const notes: string[] = [];
  const ignored = read.ignored ?? [];
  // Jogs up to 2" (or a little over half a wall) are wobble, not walls; corners tidied over a wall and a half.
  const minStep = Math.max(1.5, Math.min(0.6 * t, 2 / scale0));
  const shortLen = 1.6 * t;

  // The read must be of this picture: its rooms' sides (all but those it marks open) lie along the walls found, within a
  // foot and a half. A read of another picture, or walls this picture does not show plainly, and the read stands as read.
  {
    const near = dilate(pix.walls, w, h, Math.round(18 / scale0) | 1);
    let n = 0;
    let on = 0;
    for (const room of read.rooms) {
      const open = new Set(room.openings.filter((o) => o.kind === "opening" && parseSize(o.size)[0] === null).map((o) => o.wall));
      room.corners.forEach((a, i) => {
        if (open.has(i)) return;
        const b = room.corners[(i + 1) % room.corners.length] as P;
        for (let f = 0.1; f < 0.95; f += 0.1) {
          n++;
          const x = Math.round(a.x + (b.x - a.x) * f);
          const y = Math.round(a.y + (b.y - a.y) * f);
          if (x >= 0 && y >= 0 && x < w && y < h && near[y * w + x]) on++;
        }
      });
    }
    if (n === 0 || on < 0.8 * n) return null;
  }

  // Each read room's outline over the regions.
  const R = pix.regionCount;
  const overlap = read.rooms.map(() => new Float64Array(R));
  read.rooms.forEach((room, r) => {
    const ov = overlap[r] as Float64Array;
    fillPolygon(room.corners, w, h, (p) => {
      const g = pix.region[p] as number;
      ov[g] = (ov[g] as number) + 1;
    });
  });

  // Which rooms are in which region: a room is in a region holding a fair share of it, or most of which it covers.
  const regionRooms: number[][] = Array.from({ length: R }, () => []);
  read.rooms.forEach((_, r) => {
    const ov = overlap[r] as Float64Array;
    let inside = 0;
    for (let g = 2; g < R; g++) inside += ov[g] as number;
    for (let g = 2; g < R; g++) {
      const o = ov[g] as number;
      if (o > 0 && (o >= 0.2 * inside || o >= 0.5 * (pix.regionArea[g] as number))) (regionRooms[g] as number[]).push(r);
    }
  });

  // Regions parted only by a bare gap (no window, nothing drawn in it) with one room read on both sides: one space. A
  // hall narrowed by a closet looks like a doorway; the read says it is one hall.
  const parent = Array.from({ length: R }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i] as number)));
  const reopened: { gi: number; into: number }[] = [];
  pix.gaps.forEach((g, gi) => {
    if (g.lined) return;
    const sides = gapSides(pix, gi);
    if (!sides) return;
    const [A, B] = sides;
    if (A < 2 || B < 2 || find(A) === find(B)) return;
    if (!(regionRooms[A] as number[]).some((r) => (regionRooms[B] as number[]).includes(r))) return;
    parent[find(B)] = find(A);
    reopened.push({ gi, into: A });
  });
  const groupOf = new Int32Array(w * h).fill(-1);
  for (let p = 0; p < w * h; p++) {
    const g = pix.region[p] as number;
    if (g >= 2) groupOf[p] = find(g);
  }
  for (const { gi, into } of reopened) for (const p of pix.gapPixels[gi] ?? []) groupOf[p] = find(into);
  const groups = new Map<number, Set<number>>();
  for (let g = 2; g < R; g++) {
    const root = find(g);
    if (!groups.has(root)) groups.set(root, new Set());
    for (const r of regionRooms[g] as number[]) (groups.get(root) as Set<number>).add(r);
  }

  // Each space's pixels, gathered once.
  const groupPixels = new Map<number, number[]>();
  for (let p = 0; p < w * h; p++) {
    const g = groupOf[p] as number;
    if (g < 0) continue;
    let list = groupPixels.get(g);
    if (!list) groupPixels.set(g, (list = []));
    list.push(p);
  }
  // Spaces too small to be a closet (a nook between a door's jamb and a wall, a dimension's box) are left out.
  const minSpace = (4 * 144) / (scale0 * scale0);
  for (const [root, list] of groupPixels) if (list.length < minSpace && (groups.get(root)?.size ?? 0) === 0) groups.delete(root);
  // Each space's own outline: the plan's walls, the lines dividing lines are moved onto.
  const spaceOutline = new Map<number, P[]>();
  for (const root of groups.keys()) {
    const o = outlineOfPixels(groupPixels.get(root) ?? [], w, minStep, shortLen);
    if (o) spaceOutline.set(root, clockwise(o));
  }
  // Wall lines: every space's walls, each at its face, its middle and its far face.
  const lines: (Line & { kind: "face" | "middle" | "far"; out: number })[] = [];
  for (const o of spaceOutline.values())
    for (const e of classedEdges(o)) {
      if (e.len < 2 * t) continue;
      const k = e.cls >= 2 ? Math.SQRT2 : 1; // across counts √2 a pixel on a slope
      lines.push({ cls: e.cls, v: e.v, kind: "face", out: e.out }, { cls: e.cls, v: e.v + (e.out * k * t) / 2, kind: "middle", out: e.out }, { cls: e.cls, v: e.v + e.out * k * t, kind: "far", out: e.out });
    }

  // The scale, from what is traced so far: rooms alone in their space against their written sizes, and the numbers
  // along walls against the traced walls they sit by.
  const pairs: { inches: number; px: number }[] = [];
  for (const [root, rooms] of groups) {
    if (rooms.size !== 1) continue;
    const r = [...rooms][0] as number;
    const size = writtenRoomSize(read.rooms[r] as DrawnRoom, ignored);
    const o = spaceOutline.get(root);
    if (!size || !o) continue;
    const e = extent(o);
    const k = Math.abs(size[0] / e.w - size[1] / e.h) <= Math.abs(size[0] / e.h - size[1] / e.w);
    pairs.push({ inches: size[0], px: k ? e.w : e.h }, { inches: size[1], px: k ? e.h : e.w });
  }
  const allEdges = [...spaceOutline.values()].flatMap(classedEdges);
  read.rooms.forEach((room) =>
    room.walls.forEach((wall, i) => {
      const L = parseLength(wall.length);
      if (L === null) return;
      const a = room.corners[i] as P;
      const b = room.corners[(i + 1) % room.corners.length] as P;
      const e = matchEdge(a, b, allEdges, 3 * t);
      if (e) pairs.push({ inches: L, px: e.len });
    }),
  );
  const scale = fitScale(pairs) ?? scale0;

  // Each room's pixels.
  const owner = new Int32Array(w * h).fill(-1);
  const extra: ("closet" | "room")[] = [];
  for (const [root, roomSet] of groups) {
    const rooms = [...roomSet];
    const list = groupPixels.get(root) ?? [];
    if (rooms.length === 1) {
      const r = rooms[0] as number;
      for (const p of list) owner[p] = r;
      continue;
    }
    if (rooms.length === 0) {
      // A space nobody named (the reader set aside a closet's "U-2"): kept, as a closet when it is the size of one.
      const sqft = (list.length * scale * scale) / 144;
      if (sqft < 4) continue;
      const id = read.rooms.length + extra.length;
      // Unnamed: the build names it from this guess, numbered among the plan's other closets ("Closet 2").
      extra.push(sqft <= 40 ? "closet" : "room");
      for (const p of list) owner[p] = id;
      continue;
    }
    const own = spaceOutline.get(root);
    const ownFaces = own ? classedEdges(own).filter((e) => e.len >= 2 * t).map((e) => ({ cls: e.cls, v: e.v })) : [];
    splitGroup(read, pix, groupOf, root, rooms, owner, lines, ownFaces, scale, ignored);
  }

  // Outlines.
  const total = read.rooms.length + extra.length;
  const ownedPixels: number[][] = Array.from({ length: total }, () => []);
  for (let p = 0; p < w * h; p++) {
    const r = owner[p] as number;
    if (r >= 0) (ownedPixels[r] as number[]).push(p);
  }
  const outlines: (P[] | null)[] = ownedPixels.map((list) => {
    const o = list.length ? outlineOfPixels(list, w, minStep, shortLen) : null;
    return o ? clockwise(o) : null;
  });

  // A trace that does not land where the reader put the rooms is wrong somewhere (walls the picture does not show
  // plainly, a picture that is not the one read): the read is built as it stands instead.
  {
    let fair = 0;
    let named = 0;
    read.rooms.forEach((room, r) => {
      const traced = outlines[r];
      if (room.corners.length < 3) return;
      named++;
      if (traced && overlapShare(room.corners, traced, w, h) >= 0.35) fair++;
    });
    if (named === 0 || fair < (2 / 3) * named) return null;
  }

  // The rooms, with what was read in them moved onto their traced walls.
  const sizes: PlanTrace["sizes"] = [];
  const rooms: DrawnRoom[] = [];
  for (let r = 0; r < total; r++) {
    const corners = outlines[r] ?? null;
    const drawn = r < read.rooms.length ? (read.rooms[r] as DrawnRoom) : null;
    if (!corners) {
      if (drawn) {
        notes.push(`${drawn.name ?? "A room"} could not be traced from the plan's walls and is as read.`);
        rooms.push(drawn);
      }
      continue;
    }
    const n = corners.length;
    // Where another room's floor lies just past a side, that stretch is open. Open nearly all along, the side is a wall
    // Scrivn leaves out; open for a stretch, an opening that wide in a wall that stands.
    const open = corners.map(() => false);
    const openings: DrawnOpening[] = [];
    corners.forEach((a, i) => {
      const b = corners[(i + 1) % n] as P;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 2) return;
      const nx = (b.y - a.y) / len;
      const ny = -(b.x - a.x) / len;
      const steps = Math.max(2, Math.round(len));
      const isOpen: boolean[] = [];
      // Just past the side: inside another traced room, or (between rooms a wall apart) in the wall.
      const past = Math.min(2.5, 0.4 * t);
      for (let k = 0; k < steps; k++) {
        const f = (k + 0.5) / steps;
        const q = { x: a.x + (b.x - a.x) * f + nx * past, y: a.y + (b.y - a.y) * f + ny * past };
        isOpen.push(outlines.some((o, k2) => k2 !== r && o !== null && insidePoly(q, o)));
      }
      const share = isOpen.filter(Boolean).length / steps;
      if (share >= 0.85) {
        open[i] = true;
        openings.push({ kind: "opening", wall: i, at: 0.5, size: null, sure: true });
        return;
      }
      // Each open stretch 18" or more.
      let start = -1;
      for (let k = 0; k <= steps; k++) {
        const on = k < steps && isOpen[k];
        if (on && start < 0) start = k;
        if (!on && start >= 0) {
          const inches = ((k - start) / steps) * len * scale;
          if (inches >= 18) openings.push({ kind: "opening", wall: i, at: (start + k) / 2 / steps, size: inchesText(inches), sure: true });
          start = -1;
        }
      }
    });
    const items: DrawnRoom["items"] = [];
    const walls: { length: string | null }[] = corners.map(() => ({ length: null }));
    if (drawn) {
      // Numbers: each to the traced wall it sits by, where it is that wall's (a number the reader put on a wall the trace
      // has split or joined belongs to another length, and is left off rather than shown against the wrong one).
      drawn.walls.forEach((wall, i) => {
        const L = parseLength(wall.length);
        if (L === null) return;
        const a = drawn.corners[i] as P;
        const b = drawn.corners[(i + 1) % drawn.corners.length] as P;
        const j = nearestEdge(corners, a, b);
        if (j < 0 || (walls[j] as { length: string | null }).length) return;
        const c = corners[j] as P;
        const d = corners[(j + 1) % n] as P;
        if (Math.abs(Math.hypot(d.x - c.x, d.y - c.y) * scale - L) <= Math.max(6, 0.1 * L)) (walls[j] as { length: string | null }).length = wall.length;
      });
      for (const o of drawn.openings) {
        // An open side the reader marked is the trace's own business now.
        if (o.kind === "opening" && parseSize(o.size)[0] === null) continue;
        const a = drawn.corners[o.wall] as P;
        const b = drawn.corners[(o.wall + 1) % drawn.corners.length] as P;
        const q = { x: a.x + (b.x - a.x) * o.at, y: a.y + (b.y - a.y) * o.at };
        const j = nearestEdgeTo(corners, q, dirClass(a, b));
        if (j < 0 || open[j]) continue;
        const c = corners[j] as P;
        const d = corners[(j + 1) % n] as P;
        const L2 = (d.x - c.x) ** 2 + (d.y - c.y) ** 2 || 1;
        let at = ((q.x - c.x) * (d.x - c.x) + (q.y - c.y) * (d.y - c.y)) / L2;
        // The gap in the wall's band there, when the plan draws one: its middle, and its width when none is written.
        const gap = gapNear(pix, q, c, d, 1.2 * (o.size ? (parseSize(o.size)[0] ?? 36) : 36) / scale);
        let size = o.size;
        // A gap longer than such a door can be is a door and the windows beside it run together: the read's place stands.
        const widest = o.kind === "sliding" ? 120 : o.kind === "bifold" || o.kind === "opening" ? 96 : o.kind === "window" ? 240 : 48;
        if (gap && gap.length * scale <= widest) {
          at = ((gap.mid.x - c.x) * (d.x - c.x) + (gap.mid.y - c.y) * (d.y - c.y)) / L2;
          if (!size && o.kind !== "window") size = inchesText(gap.length * scale);
        }
        at = Math.min(0.97, Math.max(0.03, at));
        const reversed = (b.x - a.x) * (d.x - c.x) + (b.y - a.y) * (d.y - c.y) < 0;
        const hinge = o.hinge && reversed ? (o.hinge === "start" ? "end" : "start") : o.hinge;
        openings.push({ ...o, wall: j, at, size, orWall: null, ...(hinge ? { hinge } : {}) });
      }
      for (const it of drawn.items) {
        const a = drawn.corners[it.wall] as P;
        const b = drawn.corners[(it.wall + 1) % drawn.corners.length] as P;
        const q0 = { x: a.x + (b.x - a.x) * it.from, y: a.y + (b.y - a.y) * it.from };
        const q1 = { x: a.x + (b.x - a.x) * it.to, y: a.y + (b.y - a.y) * it.to };
        const j = nearestEdgeTo(corners, { x: (q0.x + q1.x) / 2, y: (q0.y + q1.y) / 2 }, dirClass(a, b));
        if (j < 0) continue;
        const c = corners[j] as P;
        const d = corners[(j + 1) % n] as P;
        const L2 = (d.x - c.x) ** 2 + (d.y - c.y) ** 2 || 1;
        const f = (q: P) => Math.min(1, Math.max(0, ((q.x - c.x) * (d.x - c.x) + (q.y - c.y) * (d.y - c.y)) / L2));
        const [from, to] = [f(q0), f(q1)].sort((x, y) => x - y) as [number, number];
        items.push({ ...it, wall: j, from, to });
      }
    }
    const name = drawn ? drawn.name : null;
    const guess = drawn ? drawn.guess : (extra[r - read.rooms.length] as "closet" | "room");
    rooms.push({
      name,
      guess,
      corners: corners.map((c) => ({ x: Math.round(c.x * 100) / 100, y: Math.round(c.y * 100) / 100 })),
      walls,
      ceiling: drawn ? drawn.ceiling : null,
      openings,
      items,
      ...(drawn?.stairs ? { stairs: drawn.stairs } : {}),
      ...(drawn?.size ? { size: drawn.size } : {}),
    });
    const e = extent(corners);
    sizes.push({ room: rooms.length - 1, name: name ?? (guess === "closet" ? "Closet" : "Room"), width: e.w * scale, depth: e.h * scale, written: drawn ? writtenRoomSize(drawn, ignored) : null });
  }

  return { read: { ...read, rooms, traced: { inchesPerPixel: scale } }, inchesPerPixel: scale, sizes, notes };
}

/** The outline of a set of pixels (indices into a picture [w] wide), worked on its own box. */
function outlineOfPixels(list: number[], w: number, minStep: number, shortLen: number): P[] | null {
  if (list.length === 0) return null;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of list) {
    const x = p % w;
    const y = (p - x) / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const bx = x0 - 1;
  const by = y0 - 1;
  const bw = x1 - x0 + 3;
  const bh = y1 - y0 + 3;
  const m = new Uint8Array(bw * bh);
  for (const p of list) {
    const x = p % w;
    m[((p - x) / w - by) * bw + (x - bx)] = 1;
  }
  keepLargest(m, bw, bh);
  const o = outlineOf(m, bw, bh, minStep, shortLen);
  return o ? o.map((c) => ({ x: c.x + bx, y: c.y + by })) : null;
}

/** The share of two outlines' joint area they have in common (intersection over union), on the pixel grid. */
function overlapShare(a: P[], b: P[], w: number, h: number): number {
  const seen = new Map<number, number>();
  fillPolygon(a, w, h, (p) => seen.set(p, 1));
  let both = 0;
  let onlyB = 0;
  fillPolygon(b, w, h, (p) => {
    if (seen.has(p)) both++;
    else onlyB++;
  });
  const union = seen.size + onlyB;
  return union ? both / union : 0;
}

/** The extent of [poly]: its least and greatest x and y. */
function extentOfPoly(poly: P[]): { x0: number; x1: number; y0: number; y1: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of poly) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, x1, y0, y1 };
}

/** Whether [q] is inside [poly] (even-odd). */
function insidePoly(q: P, poly: P[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i] as P;
    const b = poly[j] as P;
    if (a.y > q.y !== b.y > q.y && q.x < ((b.x - a.x) * (q.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

/** 4'10" from 58.2 inches. */
function inchesText(inches: number): string {
  const total = Math.round(inches);
  const f = Math.floor(total / 12);
  const i = total - f * 12;
  return `${f}'${i}"`;
}

/** The outline edge that the read wall [a]-[b] is: the same direction, near its line, overlapping it most. */
function matchEdge(a: P, b: P, edges: OutEdge[], within: number): OutEdge | null {
  const cls = dirClass(a, b);
  if (cls < 0) return null;
  const v = (acrossOf(cls, a) + acrossOf(cls, b)) / 2;
  const along = (p: P) => (cls === 0 ? p.x : cls === 1 ? p.y : cls === 2 ? p.x + p.y : p.x - p.y);
  const [r0, r1] = [along(a), along(b)].sort((x, y) => x - y) as [number, number];
  let best: OutEdge | null = null;
  let bestScore = 0;
  for (const e of edges) {
    if (e.cls !== cls || Math.abs(e.v - v) > within * (cls >= 2 ? Math.SQRT2 : 1)) continue;
    const [e0, e1] = [along(e.a), along(e.b)].sort((x, y) => x - y) as [number, number];
    const shared = Math.min(r1, e1) - Math.max(r0, e0);
    const span = Math.max(r1, e1) - Math.min(r0, e0);
    const score = span > 0 ? shared / span : 0;
    if (score > bestScore) [best, bestScore] = [e, score];
  }
  return bestScore >= 0.6 ? best : null;
}

/** The edge of [poly] that the read wall [a]-[b] lies along: same direction, nearest its middle; or -1. */
function nearestEdge(poly: P[], a: P, b: P): number {
  return nearestEdgeTo(poly, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dirClass(a, b));
}

/** The edge of [poly] nearest [q], of class [cls] when there is one that way; or -1. */
function nearestEdgeTo(poly: P[], q: P, cls: number): number {
  let best = -1;
  let bestD = Infinity;
  for (const pass of [true, false]) {
    poly.forEach((c, j) => {
      const d = poly[(j + 1) % poly.length] as P;
      if (pass && cls >= 0 && dirClass(c, d) !== cls) return;
      const L2 = (d.x - c.x) ** 2 + (d.y - c.y) ** 2 || 1;
      const f = Math.min(1, Math.max(0, ((q.x - c.x) * (d.x - c.x) + (q.y - c.y) * (d.y - c.y)) / L2));
      const dist = Math.hypot(q.x - (c.x + (d.x - c.x) * f), q.y - (c.y + (d.y - c.y) * f));
      if (dist < bestD) [best, bestD] = [j, dist];
    });
    if (best >= 0) break;
  }
  return best;
}

/** A closed gap lying along the wall [c]-[d] within [within] pixels of [q]: its middle and its length in pixels. */
function gapNear(pix: PlanPixels, q: P, c: P, d: P, within: number): { mid: P; length: number } | null {
  const cls = dirClass(c, d);
  let best: { mid: P; length: number } | null = null;
  let bestD = within;
  pix.gaps.forEach((g) => {
    if (g.o !== cls) return;
    const mid = fromAlongAcross(g.o, (g.s0 + g.s1) / 2, (g.c0 + g.c1) / 2);
    // On the wall's line (within a wall's thickness and a bit), and near the read's mark.
    const L = Math.hypot(d.x - c.x, d.y - c.y) || 1;
    const off = Math.abs((d.x - c.x) * (c.y - mid.y) - (c.x - mid.x) * (d.y - c.y)) / L;
    if (off > 2 * pix.thickness) return;
    const dist = Math.hypot(mid.x - q.x, mid.y - q.y);
    if (dist < bestD) [best, bestD] = [{ mid, length: g.length }, dist];
  });
  return best;
}

/* ── Gaps' sides ───────────────────────────────────────────────────────────────────────────── */

/** The regions either side of a gap's band, at its middle. */
function gapSides(pix: PlanPixels, gi: number): [number, number] | null {
  const g = pix.gaps[gi];
  if (!g) return null;
  const s = Math.round((g.s0 + g.s1) / 2);
  const look = (c: number, dir: number): number => {
    for (let k = 0; k < 6; k++) {
      const cc = c + dir * k;
      const ss = g.o >= 2 && (s + cc) % 2 !== 0 ? s + 1 : s;
      const { x, y } = fromAlongAcross(g.o, ss, cc);
      if (x < 0 || y < 0 || x >= pix.width || y >= pix.height) return -1;
      const reg = pix.region[y * pix.width + x] as number;
      if (reg !== 0) return reg;
    }
    return -1;
  };
  const A = look(g.c0 - 1, -1);
  const B = look(g.c1 + 1, 1);
  return A >= 0 && B >= 0 ? [A, B] : null;
}

/** Keeps only the largest 4-connected part of [mask], with its holes filled. Works within the mask's own box. */
function keepLargest(mask: Uint8Array, w: number, h: number): void {
  let x0 = w;
  let x1 = -1;
  let y0 = h;
  let y1 = -1;
  for (let p = 0; p < w * h; p++)
    if (mask[p]) {
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  if (x1 < 0) return;
  // The box with a free margin of one pixel all round.
  const bx = x0 - 1;
  const by = y0 - 1;
  const bw = x1 - x0 + 3;
  const bh = y1 - y0 + 3;
  const sub = new Uint8Array(bw * bh);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) sub[(y - by) * bw + (x - bx)] = mask[y * w + x] as number;
  const parts = components(sub, bw, bh);
  let best = 1;
  for (let i = 2; i <= parts.count; i++) if ((parts.area[i] as number) > (parts.area[best] as number)) best = i;
  // Holes: what the box's margin cannot reach round the kept part.
  const out = new Uint8Array(bw * bh);
  const stack = new Int32Array(bw * bh);
  let top = 0;
  out[0] = 1;
  stack[top++] = 0;
  while (top) {
    const q = stack[--top] as number;
    const x = q % bw;
    const tryAt = (n: number) => {
      if (!out[n] && parts.label[n] !== best) {
        out[n] = 1;
        stack[top++] = n;
      }
    };
    if (x > 0) tryAt(q - 1);
    if (x < bw - 1) tryAt(q + 1);
    if (q >= bw) tryAt(q - bw);
    if (q < bw * (bh - 1)) tryAt(q + bw);
  }
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) mask[y * w + x] = out[(y - by) * bw + (x - bx)] ? 0 : 1;
}

/* ── Dividing an open space between the rooms read in it ───────────────────────────────────── */

/** A read room's edge that divides it from another room in the same open space. */
interface DivEdge {
  room: number;
  edge: number;
  cls: number;
  v: number;
}

/**
 * The read outlines of [rooms] with each classed edge laid on its line: the edges in [moved] on the line given, the rest
 * on their own (a read edge a few degrees off level is made level), corners where the lines meet.
 */
function straightened(read: HandSketchRead, rooms: number[], moved: Map<string, number>): Map<number, P[]> {
  const out = new Map<number, P[]>();
  for (const r of rooms) {
    const cs = (read.rooms[r] as DrawnRoom).corners;
    const n = cs.length;
    const edgeLine = cs.map((a, i) => {
      const b = cs[(i + 1) % n] as P;
      const cls = dirClass(a, b);
      if (cls < 0) return null;
      return { cls, v: moved.get(`${r}:${i}`) ?? (acrossOf(cls, a) + acrossOf(cls, b)) / 2 };
    });
    out.set(
      r,
      cs.map((c, i) => {
        const before = edgeLine[(i - 1 + n) % n];
        const after = edgeLine[i];
        if (before && after) {
          const m = meet(before.cls, before.v, after.cls, after.v);
          if (m) return m;
        }
        // One side not straight (or both the same way): the corner slides onto whichever line there is.
        const line = after ?? before;
        if (!line) return c;
        const d = line.v - acrossOf(line.cls, c);
        return line.cls === 0 ? { x: c.x, y: c.y + d } : line.cls === 1 ? { x: c.x + d, y: c.y } : line.cls === 2 ? { x: c.x + d / 2, y: c.y - d / 2 } : { x: c.x + d / 2, y: c.y + d / 2 };
      }),
    );
  }
  return out;
}

/**
 * The pixels of the space [root] shared out between [rooms], returning the dividing lines used.
 *  1. The read outlines' edges that run through the open floor (floor both sides) are the dividing lines. Those on one
 *     line (two rooms' shared side) move together.
 *  2. Each dividing line moves onto a wall line of the plan near it (the line of a wall that stops at the opening: its
 *     face, middle or far face), and, where rooms in the space have written sizes, onto the one that makes them closest
 *     to written, without wandering far for little gain.
 *  3. Each pixel goes to the room whose outline holds it. Pixels no outline holds (or two do) go, a patch at a time, to
 *     the room they border most; a room's slivers and stray bits likewise.
 */
function splitGroup(
  read: HandSketchRead,
  pix: PlanPixels,
  groupOf: Int32Array,
  root: number,
  rooms: number[],
  owner: Int32Array,
  lines: (Line & { kind: string; out: number })[],
  ownFaces: Line[],
  scale: number,
  ignored: string[],
): Line[] {
  const { width: w, height: h } = pix;
  const t = pix.thickness;
  const inGroup = (p: number) => groupOf[p] === root;
  const inGroupAt = (x: number, y: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    return xi >= 0 && yi >= 0 && xi < w && yi < h && inGroup(yi * w + xi);
  };

  // 1. Dividing edges.
  const divs: DivEdge[] = [];
  for (const r of rooms) {
    const cs = (read.rooms[r] as DrawnRoom).corners;
    cs.forEach((a, i) => {
      const b = cs[(i + 1) % cs.length] as P;
      const cls = dirClass(a, b);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (cls < 0 || len < 2 * t) return;
      const nx = (b.y - a.y) / len;
      const ny = -(b.x - a.x) / len;
      const off = t + 2;
      let both = 0;
      let k = 0;
      for (let f = 0.1; f <= 0.9; f += 0.05, k++) {
        const x = a.x + (b.x - a.x) * f;
        const y = a.y + (b.y - a.y) * f;
        if (inGroupAt(x + nx * off, y + ny * off) && inGroupAt(x - nx * off, y - ny * off)) both++;
      }
      if (both >= 0.5 * k) divs.push({ room: r, edge: i, cls, v: (acrossOf(cls, a) + acrossOf(cls, b)) / 2 });
    });
  }
  // Edges on one line (within a wall's thickness) that meet or overlap along it are one dividing line: two rooms' shared
  // side, read once from each. Edges on the same line further apart are separate openings (a hall's side and a kitchen's,
  // a wall between them), and move separately (2026-11-27: Hall 1's top dragged the Kitchen/Hall 2 side up 10").
  const alongOf = (cls: number, p: P) => (cls === 0 ? p.x : cls === 1 ? p.y : cls === 2 ? p.x + p.y : p.x - p.y);
  const spanOf = (d: DivEdge): [number, number] => {
    const cs = (read.rooms[d.room] as DrawnRoom).corners;
    const a = alongOf(d.cls, cs[d.edge] as P);
    const b = alongOf(d.cls, cs[(d.edge + 1) % cs.length] as P);
    return a <= b ? [a, b] : [b, a];
  };
  const joinOf = divs.map((_, i) => i);
  const top = (i: number): number => (joinOf[i] === i ? i : (joinOf[i] = top(joinOf[i] as number)));
  divs.forEach((d, i) =>
    divs.forEach((e, j) => {
      if (j <= i || d.cls !== e.cls) return;
      const k = d.cls >= 2 ? Math.SQRT2 : 1;
      if (Math.abs(d.v - e.v) > 0.8 * t * k) return;
      const [a0, a1] = spanOf(d);
      const [b0, b1] = spanOf(e);
      if (a0 <= b1 + 1.5 * t * k && b0 <= a1 + 1.5 * t * k) joinOf[top(j)] = top(i);
    }),
  );
  const clusters: { cls: number; v: number; members: DivEdge[] }[] = [];
  const byTop = new Map<number, DivEdge[]>();
  divs.forEach((d, i) => {
    const key = top(i);
    if (!byTop.has(key)) byTop.set(key, []);
    (byTop.get(key) as DivEdge[]).push(d);
  });
  for (const members of byTop.values()) clusters.push({ cls: (members[0] as DivEdge).cls, v: members.reduce((s, m) => s + m.v, 0) / members.length, members });

  // 2. Onto the plan's wall lines.
  const sized = rooms.map((r) => ({ r, size: writtenRoomSize(read.rooms[r] as DrawnRoom, ignored) })).filter((x) => x.size !== null) as { r: number; size: [number, number] }[];
  const pos = clusters.map((c) => c.v);
  // Every other side of these rooms onto the face of its own wall (the face looking into the room) within a foot, so a
  // side that is open for a stretch and walled for the rest meets the dividing line beside it without a jog.
  const faceSnap = new Map<string, number>();
  for (const r of rooms) {
    const cs = (read.rooms[r] as DrawnRoom).corners;
    const turn = area(cs) >= 0 ? 1 : -1; // clockwise on screen: the room is to the right of each side
    cs.forEach((a, i) => {
      if (divs.some((d) => d.room === r && d.edge === i)) return;
      const b = cs[(i + 1) % cs.length] as P;
      const cls = dirClass(a, b);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (cls < 0 || len === 0) return;
      const ix = (turn * -(b.y - a.y)) / len;
      const iy = (turn * (b.x - a.x)) / len;
      const inward = Math.sign(cls === 0 ? iy : cls === 1 ? ix : cls === 2 ? ix - iy : ix + iy);
      const v = (acrossOf(cls, a) + acrossOf(cls, b)) / 2;
      let best: number | null = null;
      for (const l of lines) {
        if (l.cls !== cls || l.kind !== "face" || l.out !== -inward) continue;
        if (Math.abs(l.v - v) > (12 / scale) * (cls >= 2 ? Math.SQRT2 : 1)) continue;
        if (best === null || Math.abs(l.v - v) < Math.abs(best - v)) best = l.v;
      }
      if (best !== null) faceSnap.set(`${r}:${i}`, best);
    });
  }
  const movedMap = () => {
    const m = new Map<string, number>(faceSnap);
    clusters.forEach((c, k) => c.members.forEach((d) => m.set(`${d.room}:${d.edge}`, pos[k] as number)));
    return m;
  };
  // The extent of each sized room's floor, as its straightened outline over this space holds it.
  const layered = new Uint8Array(w * h);
  const sizeCost = (only: Set<number>): number => {
    const polys = straightened(read, rooms, movedMap());
    let cost = 0;
    for (const { r, size } of sized) {
      if (!only.has(r)) continue;
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      fillPolygon(polys.get(r) as P[], w, h, (p) => {
        if (!inGroup(p)) return;
        const x = p % w;
        const y = (p - x) / w;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      });
      if (x1 < x0) continue;
      // Capped: a room whose written size is not its extent (an L-shaped bedroom) does not drag lines about.
      cost += Math.min(48, sizeError({ w: x1 - x0 + 1, h: y1 - y0 + 1 }, size, scale));
    }
    // A line moved into another room's floor (outlines laying over each other) costs 2 ft a square foot: a written size
    // that is not the room's extent (a hall's L-shape) must not drag a line into the kitchen beside it.
    const seen: number[] = [];
    let over = 0;
    // Only rooms reaching the moved rooms' extent can be laid over by them.
    const boxOf = (poly: P[]) => ({ ...extentOfPoly(poly) });
    const moved = [...only].map((r) => boxOf(polys.get(r) as P[]));
    const reaches = (r: number) => {
      const b = boxOf(polys.get(r) as P[]);
      return moved.some((m) => b.x0 <= m.x1 && m.x0 <= b.x1 && b.y0 <= m.y1 && m.y0 <= b.y1);
    };
    for (const r of rooms)
      if (only.has(r) || reaches(r))
        fillPolygon(polys.get(r) as P[], w, h, (p) => {
        if (!inGroup(p)) return;
        const n = (layered[p] as number) + 1;
        layered[p] = n;
        if (n === 1) seen.push(p);
        else if (n === 2) over++;
      });
    for (const p of seen) layered[p] = 0;
    return cost + ((over * scale * scale) / 144) * 24;
  };
  const near = 24 / scale; // a dividing line snaps to a wall line within 2 ft
  const far = 8 * 12 / scale; // and moves for written sizes up to 8 ft
  // First onto the nearest face of a wall bounding this open space (where a room's side would carry on from the wall it
  // lines up with), else the nearest wall line of any kind.
  clusters.forEach((c, k) => {
    const within = (l: Line) => l.cls === c.cls && Math.abs(l.v - c.v) <= near * (c.cls >= 2 ? Math.SQRT2 : 1);
    const nearest = (ls: Line[]) => ls.reduce<Line | null>((b, l) => (!b || Math.abs(l.v - c.v) < Math.abs(b.v - c.v) ? l : b), null);
    const got = nearest(ownFaces.filter(within)) ?? nearest(lines.filter(within));
    if (got) pos[k] = got.v;
  });
  if (sized.length) {
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      clusters.forEach((c, k) => {
        const touched = new Set(c.members.map((d) => d.room));
        const cands = [...ownFaces, ...lines]
          .filter((l) => l.cls === c.cls && Math.abs(l.v - c.v) <= far * (c.cls >= 2 ? Math.SQRT2 : 1))
          .filter((l, i, all) => all.findIndex((m) => Math.abs(m.v - l.v) < 0.75) === i);
        if (!cands.length || ![...touched].some((r) => sized.some((s) => s.r === r))) return;
        // Rooms on either side of a line are those whose edges are on it.
        const was = pos[k] as number;
        const costHere = sizeCost(touched) + 0.15 * Math.abs(was - c.v) * scale;
        let best = was;
        let bestCost = costHere;
        for (const l of cands) {
          pos[k] = l.v;
          const cost = sizeCost(touched) + 0.15 * Math.abs(l.v - c.v) * scale;
          if (cost < bestCost - 1) [best, bestCost] = [l.v, cost];
        }
        pos[k] = best;
        if (best !== was) changed = true;
      });
      if (!changed) break;
    }
  }

  // 3. Pixels to rooms.
  const polys = straightened(read, rooms, movedMap());
  const claim = new Int32Array(w * h).fill(-1);
  for (const r of rooms)
    fillPolygon(polys.get(r) as P[], w, h, (p) => {
      if (inGroup(p)) claim[p] = claim[p] === -1 ? r : -2;
    });
  for (let p = 0; p < w * h; p++) if (claim[p] === -2) claim[p] = -1;
  // A room's slivers (thinner than a wall or so) and stray bits are given up, then everything unheld goes by contact.
  const shedSlivers = () => {
    for (const r of rooms) {
      const m = new Uint8Array(w * h);
      for (let p = 0; p < w * h; p++) if (claim[p] === r) m[p] = 1;
      const kept = openSquare(m, w, h, Math.max(3, Math.round(1.2 * t) | 1));
      const parts = components(kept, w, h);
      let best = 0;
      for (let i = 1; i <= parts.count; i++) if (!best || (parts.area[i] as number) > (parts.area[best] as number)) best = i;
      for (let p = 0; p < w * h; p++) if (m[p] && (!kept[p] || parts.label[p] !== best)) claim[p] = -1;
    }
  };
  shedSlivers();
  const sizeOf = new Map(sized.map((s) => [s.r, s.size] as const));
  byContact(
    claim,
    inGroup,
    w,
    h,
    (r, box) => {
      const size = sizeOf.get(r);
      return size ? sizeError({ w: box.x1 - box.x0 + 1, h: box.y1 - box.y0 + 1 }, size, scale) : null;
    },
    4 * t * t,
  );
  // Once more: slivers the sharing left (a pixel's width along a wall, ridden along with a patch) go by contact alone.
  shedSlivers();
  byContact(claim, inGroup, w, h, () => null, Infinity);
  for (let p = 0; p < w * h; p++) if (inGroup(p) && (claim[p] as number) >= 0) owner[p] = claim[p] as number;
  return clusters.map((c, k) => ({ cls: c.cls, v: pos[k] as number }));
}

/** Opening (erode then dilate) by a [k]×[k] square: what a square that size can reach. */
function openSquare(mask: Uint8Array, w: number, h: number, k: number): Uint8Array {
  return dilate(erode(mask, w, h, k), w, h, k);
}

interface Box {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/**
 * Each patch of unheld pixels (-1) in the space goes to a room it borders: the one whose written size it brings it
 * nearer (by [sizeError], inches, null for a room with none), else the one it borders most.
 */
function byContact(claim: Int32Array, inGroup: (p: number) => boolean, w: number, h: number, sizeError: (room: number, box: Box) => number | null, minPatch: number): void {
  for (let round = 0; round < 6; round++) {
    const free = new Uint8Array(w * h);
    let any = false;
    for (let p = 0; p < w * h; p++)
      if (inGroup(p) && claim[p] === -1) {
        free[p] = 1;
        any = true;
      }
    if (!any) return;
    // Each room's extent as held now.
    const boxes = new Map<number, Box>();
    const grow = (m: Map<number, Box>, k: number, x: number, y: number) => {
      const b = m.get(k);
      if (!b) m.set(k, { x0: x, x1: x, y0: y, y1: y });
      else {
        if (x < b.x0) b.x0 = x;
        if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y;
        if (y > b.y1) b.y1 = y;
      }
    };
    for (let p = 0; p < w * h; p++) if (inGroup(p) && (claim[p] as number) >= 0) grow(boxes, claim[p] as number, p % w, Math.floor(p / w));
    const parts = components(free, w, h);
    const patchBox = new Map<number, Box>();
    const contact = new Map<number, Map<number, number>>();
    for (let p = 0; p < w * h; p++) {
      const part = parts.label[p] as number;
      if (!part) continue;
      const x = p % w;
      grow(patchBox, part, x, Math.floor(p / w));
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < w * (h - 1) ? p + w : -1]) {
        if (q < 0) continue;
        const r = claim[q] as number;
        if (r < 0 || !inGroup(q)) continue;
        if (!contact.has(part)) contact.set(part, new Map());
        const m = contact.get(part) as Map<number, number>;
        m.set(r, (m.get(r) ?? 0) + 1);
      }
    }
    let moved = false;
    const to = new Map<number, number>();
    for (const [part, m] of contact) {
      const pb = patchBox.get(part) as Box;
      // What taking the patch does to each bordering room's written size: a change in inches, or null. Only a real piece
      // of floor is weighed so: a sliver along a wall goes to the room it borders most.
      const change = new Map<number, number>();
      const substantial = (parts.area[part] as number) >= minPatch && Math.min(pb.x1 - pb.x0, pb.y1 - pb.y0) + 1 >= Math.sqrt(minPatch) / 2;
      for (const r of substantial ? m.keys() : []) {
        const b = boxes.get(r);
        if (!b) continue;
        const before = sizeError(r, b);
        const after = sizeError(r, { x0: Math.min(b.x0, pb.x0), x1: Math.max(b.x1, pb.x1), y0: Math.min(b.y0, pb.y0), y1: Math.max(b.y1, pb.y1) });
        if (before !== null && after !== null) change.set(r, after - before);
      }
      let best = -1;
      let bestScore = Infinity;
      for (const [r, n] of m) {
        // Sized rooms by what the patch does to them (a room it grows past its size loses it); unsized rooms neutral.
        // Contact breaks near ties: a few inches of size is worth a long shared side.
        const score = (change.get(r) ?? 0) - 0.05 * n;
        if (score < bestScore) [best, bestScore] = [r, score];
      }
      if (best >= 0) to.set(part, best);
    }
    for (let p = 0; p < w * h; p++) {
      const part = parts.label[p] as number;
      if (part && to.has(part)) {
        claim[p] = to.get(part) as number;
        moved = true;
      }
    }
    if (!moved) return;
  }
}
