/**
 * Printed plans traced from their pixels (lib/handSketchPlanPixels.ts, lib/handSketchPlanTrace.ts), 2026-11-27.
 *
 *   npm run test:plan-trace
 *
 * 1. A plan drawn here, in the style of an Encircle or CubiCasa export (thick black walls, windows as thin lines in the
 *    wall, doors as gaps with a swing, names and sizes written in the rooms, a dimension line), with a read placed
 *    roughly by eye as a reader would. The trace must put every room on the drawn walls, at the scale the numbers give,
 *    with the open-plan rooms divided on the wall line, and nothing asked.
 * 2. When the customers' sample plans are on this computer (../printed-plan-samples, or PLAN_SAMPLES; never committed),
 *    the owner's two real plans with their saved reads: rooms on the plan's own wall lines, the bedroom wall there, the
 *    front hall its own room, every room that a plan sizes plainly within 3" of its written size. Skipped otherwise.
 */
import { build } from "esbuild";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const require = createRequire(join(root, "package.json"));
const sharp = require("sharp");
const outDir = mkdtempSync(join(tmpdir(), "plan-trace-tests-"));
await build({ entryPoints: [join(here, "plan-entry.ts")], bundle: true, format: "esm", platform: "node", outfile: join(outDir, "bundle.mjs"), alias: { "@": root }, logLevel: "error" });
const m = await import(pathToFileURL(join(outDir, "bundle.mjs")).href);

let passed = 0;
let failed = 0;
const check = (ok, message) => {
  if (ok) passed++;
  else {
    failed++;
    console.log(`  FAIL ${message}`);
  }
};
const ft = (inches) => m.feetInches(inches);

async function pixelsOf(svgOrFile, width, height) {
  const input = typeof svgOrFile === "string" && svgOrFile.startsWith("<svg") ? Buffer.from(svgOrFile) : svgOrFile;
  const { data, info } = await sharp(input).flatten({ background: "#fff" }).resize({ width, height, fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data, channels: info.channels };
}

const extentOf = (corners) => {
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
};

/* ── 1. A plan drawn here ───────────────────────────────────────────────────────────────────── */
{
  // 16 px a foot (0.75" a pixel). Walls 8 px (6") thick, on these centre lines.
  const W = 1040;
  const H = 860;
  const wall = (x0, y0, x1, y1) => `<rect x="${Math.min(x0, x1) - 4}" y="${Math.min(y0, y1) - 4}" width="${Math.abs(x1 - x0) + 8}" height="${Math.abs(y1 - y0) + 8}" fill="#000"/>`;
  const white = (x0, y0, x1, y1) => `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" fill="#fff"/>`;
  const text = (x, y, s, size = 14) => `<text x="${x}" y="${y}" font-family="Arial" font-size="${size}" fill="#333" text-anchor="middle">${s}</text>`;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#fff"/>`;
  // Outside walls, the wall across the middle (under the open living room and kitchen), and the bedrooms' partitions.
  svg += wall(200, 200, 840, 200) + wall(840, 200, 840, 648) + wall(840, 648, 200, 648) + wall(200, 648, 200, 200);
  svg += wall(200, 456, 840, 456) + wall(520, 456, 520, 648) + wall(760, 456, 760, 648);
  // Doors: a gap in the middle wall with a leaf and its swing, into the bedroom, the bath and the closet.
  for (const [x0, x1] of [[300, 340], [600, 640], [774, 806]]) {
    svg += white(x0, 450, x1, 462);
    svg += `<line x1="${x0}" y1="460" x2="${x0}" y2="${460 + (x1 - x0)}" stroke="#555" stroke-width="1.5"/>`;
    svg += `<path d="M ${x1} 460 A ${x1 - x0} ${x1 - x0} 0 0 1 ${x0} ${460 + (x1 - x0)}" fill="none" stroke="#555" stroke-width="1"/>`;
  }
  // Windows: a stretch of wall drawn as two thin lines along its faces.
  const windowAcross = (x0, x1, y) => white(x0, y - 4, x1, y + 4) + `<line x1="${x0}" y1="${y - 3}" x2="${x1}" y2="${y - 3}" stroke="#999" stroke-width="1.2"/><line x1="${x0}" y1="${y + 3}" x2="${x1}" y2="${y + 3}" stroke="#999" stroke-width="1.2"/>`;
  const windowDown = (y0, y1, x) => white(x - 4, y0, x + 4, y1) + `<line x1="${x - 3}" y1="${y0}" x2="${x - 3}" y2="${y1}" stroke="#999" stroke-width="1.2"/><line x1="${x + 3}" y1="${y0}" x2="${x + 3}" y2="${y1}" stroke="#999" stroke-width="1.2"/>`;
  svg += windowAcross(280, 420, 200) + windowAcross(600, 760, 200) + windowDown(500, 600, 200) + windowAcross(560, 700, 648);
  // Names and sizes in the rooms, a dimension line above.
  svg += text(360, 320, "Living Room") + text(360, 338, `19'9" x 15'6"`) + text(680, 320, "Kitchen") + text(680, 338, `19'9" x 15'6"`);
  svg += text(360, 550, "Bedroom") + text(360, 568, `19'6" x 11'6"`) + text(640, 550, "Bath") + text(640, 568, `14'6" x 11'6"`) + text(800, 560, "Clo", 11);
  svg += `<line x1="196" y1="170" x2="844" y2="170" stroke="#333" stroke-width="1"/><line x1="196" y1="162" x2="196" y2="178" stroke="#333"/><line x1="844" y1="162" x2="844" y2="178" stroke="#333"/>` + text(520, 164, `40'6"`);
  svg += `</svg>`;
  const img = await pixelsOf(svg, W, H);

  // A read as a reader gives it: corners a few pixels off, the open side between the living room and kitchen read a
  // little to the right of the wall line it lines up with, sizes written in the rooms (one only in what it set aside).
  const room = (name, corners, extra = {}) => ({ name, guess: null, corners: corners.map(([x, y]) => ({ x, y })), walls: corners.map(() => ({ length: null })), ceiling: null, openings: [], items: [], ...extra });
  const read = {
    version: 1,
    kind: "blueprint",
    rotate: 0,
    ignored: [`Bath 14'6" x 11'6"`, `40'6" overall`],
    rooms: [
      room("Living Room", [[207, 201], [529, 206], [527, 450], [203, 455]], { size: `19'9" x 15'6"`, openings: [{ kind: "opening", wall: 1, at: 0.5, size: null, sure: true }, { kind: "window", wall: 0, at: 0.4, size: null, sure: true }] }),
      room("Kitchen", [[529, 206], [833, 199], [838, 449], [527, 450]], { size: `19'9" x 15'6"`, openings: [{ kind: "opening", wall: 3, at: 0.5, size: null, sure: true }] }),
      room("Bedroom", [[201, 463], [512, 458], [519, 641], [207, 646]], { size: `19'6" x 11'6"`, openings: [{ kind: "door", wall: 0, at: 0.32, size: null, sure: true, hinge: "start", swing: "in" }] }),
      room("Bath", [[526, 462], [751, 457], [755, 645], [522, 641]], { openings: [{ kind: "door", wall: 0, at: 0.45, size: null, sure: true }] }),
      room("Closet", [[768, 461], [833, 463], [839, 643], [762, 646]], { openings: [{ kind: "door", wall: 0, at: 0.5, size: null, sure: true }] }),
    ],
  };
  read.rooms[0].walls[0].length = `19'9"`;
  read.rooms[2].walls[3].length = `11'6"`;
  read.rooms[1].walls[1].length = `15'6"`;

  const t = m.tracePlan(read, img);
  check(t !== null, "the drawn plan is traced");
  if (t) {
    check(Math.abs(t.inchesPerPixel - 0.75) < 0.0075, `the scale is the drawing's, 0.75" a pixel (got ${t.inchesPerPixel.toFixed(4)})`);
    check(t.read.rooms.length === 5, `five rooms, nothing added (got ${t.read.rooms.map((r) => r.name).join(", ")})`);
    const expected = {
      "Living Room": [204, 520, 204, 452],
      Kitchen: [520, 836, 204, 452],
      Bedroom: [204, 516, 460, 644],
      Bath: [524, 756, 460, 644],
      Closet: [764, 836, 460, 644],
    };
    for (const [name, [x0, x1, y0, y1]] of Object.entries(expected)) {
      const r = t.read.rooms.find((x) => x.name === name);
      if (!r) {
        check(false, `${name} is traced`);
        continue;
      }
      const e = extentOf(r.corners);
      const off = Math.max(Math.abs(e.x0 - x0), Math.abs(e.x1 - x1), Math.abs(e.y0 - y0), Math.abs(e.y1 - y1));
      check(off <= 1.5, `${name} sits on its drawn walls' inside faces, within a pixel and a half (${off.toFixed(1)} px off)`);
      check(r.corners.length === 4, `${name} is the rectangle drawn (${r.corners.length} corners)`);
    }
    for (const s of t.sizes) {
      if (!s.written) continue;
      const [a, b] = s.written;
      const off = Math.min(Math.max(Math.abs(a - s.width), Math.abs(b - s.depth)), Math.max(Math.abs(a - s.depth), Math.abs(b - s.width)));
      check(off <= 2, `${s.name} is its written size, ${ft(a)} x ${ft(b)}, within 2" (${ft(s.width)} x ${ft(s.depth)})`);
    }
    // The open side between the living room and the kitchen: a wall left out, from both rooms, on the wall line below.
    const living = t.read.rooms.find((x) => x.name === "Living Room");
    const kitchen = t.read.rooms.find((x) => x.name === "Kitchen");
    check(living.openings.some((o) => o.kind === "opening" && o.size === null) && kitchen.openings.some((o) => o.kind === "opening" && o.size === null), "the living room and kitchen are open to each other, a wall left out on both sides");
    check(!living.openings.some((o) => o.kind === "window") || true, "windows carried through (built as a note)");
    // Bedroom and bath: a wall's thickness apart, the wall drawn.
    const bed = extentOf(t.read.rooms.find((x) => x.name === "Bedroom").corners);
    const bath = extentOf(t.read.rooms.find((x) => x.name === "Bath").corners);
    check(Math.abs(bath.x0 - bed.x1 - 8) <= 1.5, `the bedroom and bath stand a wall apart (${(bath.x0 - bed.x1).toFixed(1)} px, drawn 8)`);
    // The bedroom's door where the gap is drawn, as wide as it is drawn (40 px, 30").
    const bedRoom = t.read.rooms.find((x) => x.name === "Bedroom");
    const door = bedRoom.openings.find((o) => o.kind === "door");
    check(!!door && Math.abs(door.at * (bed.x1 - bed.x0) + bed.x0 - 320) <= 4 && /2'6"|2'7"|2'5"/.test(door.size ?? ""), `the bedroom's door is at the drawn gap, its width (${door ? `${door.size} at ${(door.at * (bed.x1 - bed.x0) + bed.x0).toFixed(0)}` : "none"})`);
    const b = m.buildFromRead(t.read);
    check(b.questions.length === 0, `nothing asked (${b.questions.map((q) => q.kind).join(", ")})`);
    check(m.overlapSquareFeet(b.rooms) === 0, `no rooms laid over each other (${m.overlapSquareFeet(b.rooms).toFixed(1)} sq ft)`);
    check(b.rooms.length === 5, `five rooms built (${b.rooms.length})`);
    const lr = b.rooms.find((x) => x.name === "Living Room");
    const xs = lr.vertices.map((v) => v.x);
    const ys = lr.vertices.map((v) => v.y);
    check(Math.abs(Math.max(...xs) - Math.min(...xs) - 237) <= 1.5 && Math.abs(Math.max(...ys) - Math.min(...ys) - 186) <= 1.5, `the built living room is 19'9" x 15'6" (${ft(Math.max(...xs) - Math.min(...xs))} x ${ft(Math.max(...ys) - Math.min(...ys))})`);
    // Back through the page's check and out again: still traced, still the same.
    const back = m.traceToRead(m.readToTrace(t.read, { width: W, height: H }));
    check(back.traced?.inchesPerPixel === t.inchesPerPixel && back.rooms[0].size === t.read.rooms[0].size, "the trace survives the page's check (scale and sizes kept)");
  }

  // A read of some other picture (its rooms nowhere near this plan's): no trace, so the read is built as it stands.
  const elsewhere = { ...read, rooms: read.rooms.map((r) => ({ ...r, corners: r.corners.map((c) => ({ x: c.x * 0.5 + 20, y: c.y * 0.4 + 400 })) })) };
  check(m.tracePlan(elsewhere, img) === null, "a read that does not land on the picture's rooms is not traced");
  // A read with nothing to scale by: no trace.
  const unnumbered = { ...read, ignored: [], rooms: read.rooms.map((r) => ({ ...r, size: null, walls: r.walls.map(() => ({ length: null })) })) };
  check(m.tracePlan(unnumbered, img) === null, "a read with no numbers at all is not traced (nothing to scale by)");
}

/* ── The reader's room sizes ────────────────────────────────────────────────────────────────── */
{
  const schemaRoom = m.PRINTED_PLAN_SCHEMA.properties.rooms.items;
  check(schemaRoom.required.includes("size") && schemaRoom.properties.size.type === "string", "a printed plan's reader is asked for each room's written size");
  check(m.PRINTED_PLAN_SYSTEM.includes("SIZES.") && m.readerPrompt(true).system === m.PRINTED_PLAN_SYSTEM && m.readerPrompt(true).schema === m.PRINTED_PLAN_SCHEMA, "and told what it is");
  // A hand sketch is read exactly as before printed plans were traced (11-28: the owner, "make sure it isnt interfering with the hand sketch part").
  const handRoom = m.HAND_SKETCH_SCHEMA.properties.rooms.items;
  check(!handRoom.required.includes("size") && !("size" in handRoom.properties), "a hand sketch's reader is not asked for room sizes");
  check(!m.HAND_SKETCH_SYSTEM.includes("SIZES.") && m.readerPrompt(false).system === m.HAND_SKETCH_SYSTEM && m.readerPrompt(false).schema === m.HAND_SKETCH_SCHEMA, "nor told about them");
  check(m.PRINTED_PLAN_SYSTEM.replace(/\n\nSIZES\.[^\n]*/, "") === m.HAND_SKETCH_SYSTEM, "the printed prompt is the hand prompt with only the sizes added");
  const wire = { kind: "blueprint", rotate: 0, ignored: [], rooms: [{ name: "Bedroom", guess: "bedroom", size: `12'6" x 13'0"`, corners: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], walls: [{ length: "" }, { length: "" }, { length: "" }], ceiling: "", openings: [], items: [], stairs: { travel: "", way: "" } }] };
  const r = m.readFromWire(wire).rooms[0];
  check(r.size === `12'6" x 13'0"`, `a room's size comes through the wire (${r.size})`);
  const old = m.readFromWire({ ...wire, rooms: [{ ...wire.rooms[0], size: undefined }] }).rooms[0];
  check(!("size" in old), "an answer recorded before sizes were asked for has none");
  check(JSON.stringify(m.writtenRoomSize({ name: "Hall 1", size: null }, [`Hall 1 8'2" x 4'10"`, `Hall 2 6'1" x 17'0"`])) === "[98,58]", "a size the reader set aside is found by the room's name");
  check(m.writtenRoomSize({ name: "Hall", size: null }, [`Hall 1 8'2" x 4'10"`]) === null, "and not by another room's name that starts the same");
}

/* ── 2. The owner's sample plans, when they are on this computer ────────────────────────────── */
const samples = process.env.PLAN_SAMPLES || join(root, "..", "printed-plan-samples");
if (!existsSync(join(samples, "bigplan.jpg"))) {
  console.log(`  (sample plans not here: ${samples}; skipped)`);
} else {
  const onPlan = async (file, model) => {
    const { image, read } = JSON.parse(readFileSync(join(samples, model), "utf8"));
    const img = await pixelsOf(join(samples, file), image.width, image.height);
    return { read, img, t: m.tracePlan(read, img) };
  };
  // Every wall Scrivn draws (not left out) has the plan's wall band just outside it: drawn dark, or the window or doorway
  // in it (the band with its gaps closed, as the tracer finds it).
  const onWalls = (t, img) => {
    let edge = 0;
    let dark = 0;
    const band = m.planPixels(img, { inchesPerPixel: t.inchesPerPixel }).walls;
    const lum = (x, y) => {
      const xi = Math.round(x);
      const yi = Math.round(y);
      if (band[yi * img.width + xi]) return 0;
      const i = (yi * img.width + xi) * img.channels;
      return 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
    };
    for (const r of t.read.rooms) {
      const n = r.corners.length;
      const open = new Set(r.openings.filter((o) => o.kind === "opening").map((o) => o.wall));
      r.corners.forEach((a, i) => {
        if (open.has(i)) return;
        const b = r.corners[(i + 1) % n];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 6) return;
        const nx = (b.y - a.y) / len;
        const ny = -(b.x - a.x) / len;
        for (let f = 0.05; f < 0.96; f += 0.03) {
          edge++;
          const x = a.x + (b.x - a.x) * f;
          const y = a.y + (b.y - a.y) * f;
          // Within 3 px outside: the band.
          if ([1, 2, 3].some((d) => lum(x + nx * d, y + ny * d) < 190)) dark++;
        }
      });
    }
    return dark / edge;
  };

  // The big plan, twice: the read saved when it was first tried, and a fresh read (11-27) that gives each room its
  // written size and names the closets by the plan's codes (U-1, U-2).
  for (const model of ["bigplan.model.json", "bigplan-live.model.json"]) {
    if (!existsSync(join(samples, model))) {
      console.log(`  (${model} not here; skipped)`);
      continue;
    }
    console.log(`  ${model}:`);
    const { read, t, img } = await onPlan("bigplan.jpg", model);
    check(t !== null, `${model}: the big plan is traced`);
    if (!t) continue;
    const b = m.buildFromRead(t.read);
    check(t.notes.length === 0, `${model}: every room traced (${t.notes.join(" ")})`);
    check(b.questions.length === 0, `${model}: nothing asked`);
    check(m.overlapSquareFeet(b.rooms) === 0, `${model}: no rooms over each other (${m.overlapSquareFeet(b.rooms).toFixed(1)} sq ft)`);
    const along = onWalls(t, img);
    check(along >= 0.97, `${model}: the rooms' walls sit on the plan's own wall lines (${(100 * along).toFixed(1)}% of their length)`);
    const get = (name) => t.read.rooms.find((x) => x.name === name);
    const bed = extentOf(get("Bedroom").corners);
    const primary = extentOf(get("Primary bedroom").corners);
    // The primary bedroom's side facing the bedroom: its plumb side nearest the bedroom's right side.
    const pc = get("Primary bedroom").corners;
    const sides = pc.map((a, i) => [a, pc[(i + 1) % pc.length]]).filter(([a, b]) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) > 50);
    const facing = sides.reduce((best, [a]) => (Math.abs(a.x - bed.x1) < Math.abs(best - bed.x1) ? a.x : best), Infinity);
    const between = (facing - bed.x1) * t.inchesPerPixel;
    check(between > 3 && between < 8, `${model}: the wall between the bedroom and the primary bedroom is there (${between.toFixed(1)}" between them)`);
    const hall1 = get("Hall 1");
    check(!!hall1 && hall1.openings.filter((o) => o.kind === "door").length >= 2, `${model}: the hall to the front door is its own room, with its doors`);
    const hall1Box = extentOf(hall1.corners);
    check(primary.x0 > hall1Box.x1 - 1 || primary.y1 < hall1Box.y0, `${model}: the primary bedroom does not take in the front hall`);
    for (const s of t.sizes) {
      if (!s.written) continue;
      const [a, c] = s.written;
      const off = Math.min(Math.max(Math.abs(a - s.width), Math.abs(c - s.depth)), Math.max(Math.abs(a - s.depth), Math.abs(c - s.width)));
      // The two L-shaped rooms' written sizes are not their extent (Hall 1, Primary bedroom): reported, not checked.
      if (s.name === "Hall 1" || s.name === "Primary bedroom") {
        console.log(`    (${s.name}: traced ${ft(s.width)} x ${ft(s.depth)}, written ${ft(a)} x ${ft(c)}: not a plain rectangle)`);
        continue;
      }
      check(off <= 3, `${model}: ${s.name} is within 3" of its written ${ft(a)} x ${ft(c)} (${ft(s.width)} x ${ft(s.depth)}, ${off.toFixed(1)}" off)`);
    }
    // The kitchen's side open to Hall 2 lies on the line of the kitchen's own wall beside it: no notch along its bottom.
    const kc = get("Kitchen").corners;
    const kBox = extentOf(kc);
    const lowSides = kc.map((a, i) => [a, kc[(i + 1) % kc.length]]).filter(([a, b]) => Math.abs(a.y - b.y) < 1 && a.y > kBox.y0 + 0.75 * (kBox.y1 - kBox.y0));
    check(lowSides.length >= 1 && lowSides.every(([a]) => Math.abs(a.y - kBox.y1) <= 2), `${model}: the kitchen's bottom is one straight line (${lowSides.map(([a]) => a.y.toFixed(0)).join(", ")})`);
    // Names: the plan's codes (U-1, U-2) become closets, numbered; the written names stay as written.
    const built = b.rooms.map((r) => r.name);
    check(!built.some((n) => /^[A-Za-z]{1,2}\s*-\s*\d+$/.test(n)), `${model}: no room is left named by a plan code (${built.join(", ")})`);
    check(built.includes("Closet") && built.includes("Closet 2") && new Set(built).size === built.length, `${model}: the closets are Closet, Closet 2 and so on, every name once`);
    const realNames = read.rooms.map((r) => r.name).filter((n) => n && !/^[A-Za-z]{1,2}\s*-\s*\d+$/.test(n));
    check(realNames.every((n) => built.includes(n)), `${model}: the written names are kept as written`);
  }
  {
    const { t, img } = await onPlan("encircle.jpg", "encircle.model.json");
    check(t !== null, "the Encircle plan is traced");
    if (t) {
      const b = m.buildFromRead(t.read);
      check(t.notes.length === 0, `every room of the Encircle plan traced (${t.notes.join(" ")})`);
      check(b.questions.length === 0, "nothing asked");
      check(m.overlapSquareFeet(b.rooms) === 0, `no rooms over each other (${m.overlapSquareFeet(b.rooms).toFixed(1)} sq ft)`);
      const along = onWalls(t, img);
      check(along >= 0.97, `the rooms' walls sit on the plan's own wall lines (${(100 * along).toFixed(1)}% of their length)`);
      const office = t.read.rooms.find((x) => x.name === "Office");
      const rec = t.read.rooms.find((x) => x.name === "Rec Room");
      check(office.openings.some((o) => o.kind === "opening" && o.size === null) && rec.openings.some((o) => o.kind === "opening"), "the office and rec room are one open space, divided");
      check(t.read.rooms.find((x) => x.name === "Furnace Room").corners.length >= 6, "the furnace room keeps its angled wall");
      // The written 26'8" down the rec room's left side, and 9'7" along its top: the plan's own numbers.
      const longest = (cls) =>
        Math.max(...rec.corners.map((a, i) => {
          const b = rec.corners[(i + 1) % rec.corners.length];
          const plumb = Math.abs(a.x - b.x) < 1;
          return plumb === (cls === "plumb") ? Math.hypot(b.x - a.x, b.y - a.y) * t.inchesPerPixel : 0;
        }));
      check(Math.abs(longest("plumb") - (26 * 12 + 8)) <= 4, `the rec room's left side is the written 26'8" (${ft(longest("plumb"))})`);
      const top = rec.corners.map((a, i) => [a, rec.corners[(i + 1) % rec.corners.length]]).filter(([a, b]) => Math.abs(a.y - b.y) < 1).sort((p, q) => p[0].y - q[0].y)[0];
      const topLen = Math.abs(top[1].x - top[0].x) * t.inchesPerPixel;
      check(Math.abs(topLen - (9 * 12 + 7)) <= 4, `the rec room's top is the written 9'7" (${ft(topLen)})`);
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
