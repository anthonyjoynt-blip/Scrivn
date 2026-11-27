/**
 * Hand-drawn sketch photos to Scrivn rooms: the build from a read, against the owner's tape.
 *
 *   npm run test:hand-sketch            checks, then the score against the tape
 *   npm run test:hand-sketch -- --out d  also writes each built sketch to d/<name>.sketch.json
 *
 * The reads in fixtures/ were written by hand from the owner's photos of his own drawings of two
 * rooms he has taped (no model call): what a reading pass should return. The tape is his Scrivn
 * sketch of the same rooms. So this measures the build alone — given a correct read, how close to
 * the tape do the rooms come — and keeps it from getting worse.
 */
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { score } from "./score.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const outDir = mkdtempSync(join(tmpdir(), "hand-sketch-tests-"));
const bundlePath = join(outDir, "bundle.mjs");
await build({ entryPoints: [join(here, "entry.ts")], bundle: true, format: "esm", platform: "node", outfile: bundlePath, alias: { "@": root }, logLevel: "error" });
const mod = await import(pathToFileURL(bundlePath).href);
const { parseLength, parseSize, feetInches, buildFromRead, readProblem } = mod;

let passed = 0;
let failed = 0;
const check = (ok, message) => {
  if (ok) passed++;
  else {
    failed++;
    console.log(`  FAIL ${message}`);
  }
};
const near = (a, b, within) => Math.abs(a - b) <= within;
const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
const outArg = process.argv.indexOf("--out");
const writeTo = outArg >= 0 ? process.argv[outArg + 1] : null;

/* ── Lengths as people write them ───────────────────────────────────────────────────────────── */

for (const [text, inches] of [
  ["14'3", 171], ["14'3\"", 171], ["14' 3\"", 171], ["14'-3\"", 171], ["4'11", 59], ["16'", 192], ["8'5-C", 101],
  ["144 1/2\"", 144.5], ["374\"", 374], ["5'9 1/2\"", 69.5], ["14’3”", 171], ["2.4m", 2.4 / 0.0254],
]) check(near(parseLength(text), inches, 0.01), `"${text}" reads as ${inches}" (got ${parseLength(text)})`);
for (const text of ["12", "", null, "vanity"]) check(parseLength(text) === null, `"${text}" is not taken as a length`);
const [ww, wh] = parseSize("5'9 w x 2'9 window");
check(ww === 69 && wh === 33, `"5'9 w x 2'9 window" is 5'9" by 2'9" (got ${ww}, ${wh})`);
check(feetInches(59) === "4'11\"" && feetInches(96) === "8'", "feet and inches read back");

/* ── The spare room: every wall written, the angled one a little off ────────────────────────── */

const spareRead = fixture("spare.read.json");
check(readProblem(spareRead) === null, `the spare room read is well formed (${readProblem(spareRead)})`);
const spare = buildFromRead(spareRead);
const wall = (b, room, i) => b.walls.find((w) => w.room === room && w.wall === i);
for (const [i, inches] of [[0, 171], [1, 52], [3, 59], [4, 199], [5, 141]]) {
  const w = wall(spare, 0, i);
  check(w.source === "written" && near(w.inches, inches, 0.05), `a written square wall stands exactly: ${feetInches(inches)} (got ${w.inches.toFixed(2)}", ${w.source})`);
}
const diagonal = wall(spare, 0, 2);
// 16'7" less 14'3" across and 11'9" less 4'4" and 4'11" down: 28" by 30", 41" on the angle.
check(diagonal.source === "written-differs" && near(diagonal.inches, Math.hypot(28, 30), 0.3), `the angled wall closes the room at 3'5", not the written 3'4" (got ${diagonal.inches.toFixed(2)}", ${diagonal.source})`);
check(spare.questions.some((q) => q.kind === "wallDiffers" && q.room === 0 && q.wall === 2), "and the difference is asked about");
const closetTop = wall(spare, 1, 0);
const closetLeft = wall(spare, 1, 3);
check(closetTop.source === "closed" && near(closetTop.inches, 28, 0.3), `the closet's unwritten top is what the room leaves: 2'4" (got ${closetTop.inches.toFixed(2)}", ${closetTop.source})`);
check(closetLeft.source === "closed" && near(closetLeft.inches, 82, 0.3), `and its unwritten side, 4'4" plus 2'6" (got ${closetLeft.inches.toFixed(2)}", ${closetLeft.source})`);
check(spare.rooms.length === 2 && spare.rooms[1].name === "Closet", "the closet comes out as a room of its own");
check(near(spare.rooms[0].ceilingHeightFeet, 101 / 12, 1e-6), "the written ceiling height is used");
check(spare.questions.some((q) => q.kind === "isOpening"), "the heavily drawn angled wall is asked about, not taken as a door");
check(!spare.questions.some((q) => q.kind === "tapeWall"), "no wall is left to the drawing's proportions");

/* ── The bathroom: two numbers, a vanity with none ──────────────────────────────────────────── */

const bathRead = fixture("bathroom.read.json");
check(readProblem(bathRead) === null, `the bathroom read is well formed (${readProblem(bathRead)})`);
const bath = buildFromRead(bathRead);
const top = wall(bath, 0, 0);
const left = wall(bath, 0, 3);
check(top.source === "closed" && near(top.inches, 99, 0.1), `the unwritten top is the bottom's 8'3" (got ${top.inches.toFixed(2)}", ${top.source})`);
check(left.source === "closed" && near(left.inches, 59, 0.1), `the unwritten side is the other side's 4'11" (got ${left.inches.toFixed(2)}", ${left.source})`);
check(bath.questions.some((q) => q.kind === "doorWall"), "the door drawn at a corner asks which wall it is on");
const tub = bath.rooms[0].symbols.find((s) => s.type === "fixture" && s.fixtureType === "tub");
check(tub && near(tub.widthFeet * 12, 59, 0.1) && near(tub.depthFeet * 12, 30, 0.01), `the tub drawn wall to wall is the wall's length, at a standard depth (got ${tub && (tub.widthFeet * 12).toFixed(1)} x ${tub && (tub.depthFeet * 12).toFixed(1)})`);
check(bath.placed.some((p) => p.what === "Vanity" && p.source === "drawing"), "the vanity's size is marked as from the drawing");

/* ── A model's reading builds what the hand-written one does ────────────────────────────────── */

const sortedWalls = (b) => b.walls.map((w) => Math.round(w.inches * 4) / 4).sort((p, q) => p - q);
for (const [name, hand] of [["spare", spare], ["bathroom", bath]]) {
  const model = fixture(`${name}.model.json`).read;
  check(readProblem(model) === null, `the model's ${name} read is well formed`);
  const built = buildFromRead(model);
  const a = sortedWalls(built);
  const b = sortedWalls(hand);
  check(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 0.5), `the model's ${name} read builds the same walls as the hand-written read (${a.join(", ")} vs ${b.join(", ")})`);
}

/* ── Tracing by hand ───────────────────────────────────────────────────────────────────────── */

const { emptyTrace, tapCorner, undoTap, moveCorner, setLength, setName, sharedWith, lengthText, traceProblem, traceToRead, readToTrace, answerQuestion, openQuestions } = mod;
let t = emptyTrace(1400, 1050);
check(traceProblem(t) === "noRoom", "an empty trace has nothing to build");
// The bathroom traced: its four corners as the hand-written read has them, then back to the first.
for (const p of bathRead.rooms[0].corners) t = tapCorner(t, p, 20).state;
check(t.rooms[0].closed === false && t.rooms[0].corners.length === 4, "four taps make four corners");
t = tapCorner(t, { x: bathRead.rooms[0].corners[0].x + 8, y: bathRead.rooms[0].corners[0].y - 6 }, 20).state;
check(t.rooms[0].closed && t.rooms[0].corners.length === 4, "a tap near the first corner closes the room");
check(traceProblem(t) === "noLength", "a closed room with no length typed is not built");
t = setLength(t, 0, 1, "4'11");
t = setLength(t, 0, 2, lengthText(99));
check(traceProblem(t) === null, "with a length typed it is");
const traced = buildFromRead(traceToRead(t));
const tracedWalls = sortedWalls(traced);
check(JSON.stringify(tracedWalls) === JSON.stringify(sortedWalls(bath)), `the traced bathroom builds as the hand-written read does (${tracedWalls.join(", ")})`);

// Two rooms sharing a corner: a tap near one placed lands on it exactly; moving it moves both.
let two = emptyTrace(1000, 1000);
for (const p of [{ x: 100, y: 100 }, { x: 500, y: 100 }, { x: 500, y: 400 }, { x: 100, y: 400 }, { x: 100, y: 100 }]) two = tapCorner(two, p, 20).state;
for (const p of [{ x: 507, y: 104 }, { x: 800, y: 100 }, { x: 800, y: 400 }, { x: 496, y: 396 }, { x: 503, y: 103 }]) two = tapCorner(two, p, 20).state;
check(two.rooms.length === 2 && two.rooms[1].closed, "a second room closes on its own first corner");
check(two.rooms[1].corners[0].x === 500 && two.rooms[1].corners[0].y === 100 && two.rooms[1].corners[3].x === 500 && two.rooms[1].corners[3].y === 400, "its corners near the first room's land on them exactly");
const shared = sharedWith(two, 1, 3);
check(shared && shared.room === 0 && shared.wall === 1, `the wall both rooms have is found in the first room (got ${JSON.stringify(shared)})`);
const moved = moveCorner(two, { x: 500, y: 100 }, { x: 520, y: 90 }, 20);
check(moved.rooms[0].corners[1].x === 520 && moved.rooms[1].corners[0].x === 520 && moved.rooms[0].corners[1].y === 90, "moving a shared corner moves it in both rooms");

// What a tap may not do.
let bow = emptyTrace(1000, 1000);
for (const p of [{ x: 0, y: 0 }, { x: 400, y: 400 }, { x: 400, y: 0 }]) bow = tapCorner(bow, p, 20).state;
check(tapCorner(bow, { x: 0, y: 400 }, 20).problem === "crosses", "a wall crossing an earlier one is refused");
let short = emptyTrace(1000, 1000);
for (const p of [{ x: 0, y: 0 }, { x: 400, y: 0 }]) short = tapCorner(short, p, 20).state;
check(tapCorner(short, { x: 2, y: 2 }, 20).problem === "tooFew", "two corners cannot close a room");
const undone = undoTap(t);
check(undone.rooms[0].closed === false && undone.rooms[0].corners.length === 4, "undo reopens the room last closed");
check(undoTap(undone).rooms[0].corners.length === 3, "and then takes back its last corner");

for (const [inches, text] of [[41, "3'5\""], [171.5, "14'3 1/2\""], [5.375, "0'5 3/8\""], [96, "8'"]]) {
  check(lengthText(inches) === text && Math.abs(parseLength(text) - inches) < 1e-9, `${inches}" is written ${text} and read back (got ${lengthText(inches)})`);
}

// A model's reading corrected in the tracer keeps its doors and fixtures, and its corners are fixed in number.
const fromModel = readToTrace(fixture("bathroom.model.json").read, { width: 1050, height: 1400 });
check(fromModel.locked && tapCorner(fromModel, { x: 10, y: 10 }, 20).state === fromModel, "a model's reading takes no new corners");
check(traceToRead(fromModel).rooms[0].items.length === 3, "and keeps its fixtures through the tracer");

/* ── The build's questions, answered ───────────────────────────────────────────────────────── */

let read = bathRead;
let dismissed = [];
const ask = () => buildFromRead(read).questions;
const byKind = (k) => openQuestions(ask(), dismissed).find((q) => q.kind === k);
({ read, dismissed } = answerQuestion(read, byKind("roomName"), { kind: "roomName", name: "Main bath" }, dismissed));
check(!byKind("roomName") && buildFromRead(read).rooms[0].name === "Main bath", "naming the room answers it");
const doorQ = byKind("doorWall");
({ read, dismissed } = answerQuestion(read, doorQ, { kind: "doorWall", wall: doorQ.walls[1] }, dismissed));
const door = read.rooms[0].openings[0];
check(!byKind("doorWall") && door.wall === doorQ.walls[1] && door.orWall === null && door.at === 1, `choosing the other wall moves the door to that corner's end of it (wall ${door.wall}, at ${door.at})`);
let spareRead2 = spareRead;
let spareDismissed = [];
const spareQ = (k) => openQuestions(buildFromRead(spareRead2).questions, spareDismissed).find((q) => q.kind === k);
({ read: spareRead2, dismissed: spareDismissed } = answerQuestion(spareRead2, spareQ("isOpening"), { kind: "isOpening", yes: false }, spareDismissed));
check(!spareQ("isOpening") && spareRead2.rooms[0].openings.length === 2, "saying the heavy wall is no door takes the door away");
const differs = spareQ("wallDiffers");
({ read: spareRead2, dismissed: spareDismissed } = answerQuestion(spareRead2, differs, { kind: "wallDiffers", length: lengthText(differs.closes) }, spareDismissed));
check(!spareQ("wallDiffers"), "taking the length the room closes at answers the angled wall");
// One wall typed in a rectangle leaves the other way to the drawing: asked, and left alone when asked to.
let rough = { ...bathRead, rooms: [{ ...bathRead.rooms[0], walls: [{ length: null }, { length: null }, { length: "8'3" }, { length: null }] }] };
let roughDismissed = [];
const tape1 = openQuestions(buildFromRead(rough).questions, roughDismissed).filter((q) => q.kind === "tapeWall");
check(tape1.length === 2, `with one wall typed, the two the drawing sets are asked to be taped (got ${tape1.length})`);
({ read: rough, dismissed: roughDismissed } = answerQuestion(rough, tape1[0], { kind: "tapeWall", length: null }, roughDismissed));
check(openQuestions(buildFromRead(rough).questions, roughDismissed).filter((q) => q.kind === "tapeWall").length === 1, "leaving one as drawn stops it being asked");
({ read: rough, dismissed: roughDismissed } = answerQuestion(rough, tape1[1], { kind: "tapeWall", length: "4'11" }, roughDismissed));
check(openQuestions(buildFromRead(rough).questions, roughDismissed).filter((q) => q.kind === "tapeWall").length === 0, "and typing the other settles both");

/* ── Rooms found in a photo without AI (lib/handSketchBoxes.ts), and joining what is not a room ─ */

{
  const { findBoxes, foundToTrace, joinRoom } = mod;
  // A drawing on graph paper: blue grid every 40 px, a hand's shadow over the left third, a big room with a closet in
  // its top right corner, and a tub's edge drawn across the bottom of the closet-less side. Pen lines 3 px, slightly
  // off square, one wall bowed.
  const W = 900;
  const H = 700;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const shade = x < 300 ? 0.62 : 1;
      let [R, G, B] = [235 * shade, 228 * shade, 215 * shade];
      if (x % 40 === 0 || y % 40 === 0) [R, G, B] = [R * 0.55, G * 0.62, B * 0.8];
      data[i] = R;
      data[i + 1] = G;
      data[i + 2] = B;
      data[i + 3] = 255;
    }
  const pen = (a, b, bow = 0) => {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const nx = -(b.y - a.y) / len;
    const ny = (b.x - a.x) / len;
    for (let s = 0; s <= len; s += 0.5) {
      const t = s / len;
      const off = bow * Math.sin(Math.PI * t);
      const cx = a.x + (b.x - a.x) * t + nx * off;
      const cy = a.y + (b.y - a.y) * t + ny * off;
      for (let oy = -1.5; oy <= 1.5; oy += 0.5)
        for (let ox = -1.5; ox <= 1.5; ox += 0.5) {
          const x = Math.round(cx + ox);
          const y = Math.round(cy + oy);
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const i = (y * W + x) * 4;
          const k = x < 300 ? 0.62 : 1;
          data[i] = 25 * k;
          data[i + 1] = 22 * k;
          data[i + 2] = 20 * k;
        }
    }
  };
  const A = { x: 120, y: 110 }; // big room, top left
  const B = { x: 780, y: 104 };
  const C = { x: 786, y: 600 };
  const D = { x: 126, y: 606 };
  pen(A, B);
  pen(B, C);
  pen(C, D);
  pen(D, A, 9); // the bowed wall
  pen({ x: 560, y: 106 }, { x: 562, y: 300 }); // the closet's side
  pen({ x: 562, y: 300 }, { x: 783, y: 298 }); // the closet's front
  pen({ x: 124, y: 480 }, { x: 785, y: 476 }); // a tub's edge, wall to wall
  pen({ x: 124, y: 200 }, { x: 190, y: 266 }); // a door drawn open off the left wall
  const found = findBoxes({ width: W, height: H, data });
  check(found.rooms.length === 3, `a drawing of a room, a closet and a tub's edge gives three shapes (got ${found.rooms.length})`);
  const near = (p, q, d) => Math.hypot(p.x - q.x, p.y - q.y) <= d;
  const hasCorner = (pt) => found.rooms.some((r) => r.corners.some((c) => near(c, pt, 12)));
  check([A, B, C, D].every(hasCorner), "the room's four corners are found within 12 px, the bowed wall taken straight");
  const counts = found.rooms.map((r) => r.corners.length).sort().join(",");
  check(counts === "4,4,6", `the closet and the tub four corners each, the room round them six (got ${counts})`);

  check(found.swings.length === 1 && near(found.swings[0].hinge, { x: 124, y: 200 }, 14), `the door drawn open is found, hinged on the wall (got ${JSON.stringify(found.swings)})`);
  let ft = foundToTrace(found.rooms, { width: W, height: H }, found.swings);
  const doors = ft.rooms.flatMap((r) => r.openings ?? []);
  check(doors.length === 1 && doors[0].kind === "door" && doors[0].sure === false, "it goes on its room as a door to be confirmed");
  check(ft.found && !ft.locked && ft.rooms.every((r) => r.closed && r.lengths.every((l) => l === null)), "found rooms come in closed, with no numbers yet");
  // The tub's shape is the one along the bottom; joined, the room below the closet is one outline again.
  const tub = ft.rooms.findIndex((r) => r.corners.every((c) => c.y > 440));
  check(tub >= 0, "the tub's edge made a shape of its own");
  const below = ft.rooms.findIndex((r, i) => i !== tub && r.corners.some((c) => c.y > 440));
  ft = setLength(ft, below, 0, "9'");
  const joined = joinRoom(ft, tub, "tub");
  check(!!joined && joined.state.rooms.length === 2, "joining the tub's shape leaves two rooms");
  const into = joined.state.rooms[joined.into];
  check(into.corners.some((c) => near(c, D, 12)) && into.corners.some((c) => near(c, C, 12)), "the joined room runs down to the room's bottom corners");
  check(!into.corners.some((c) => c.y > 440 && c.y < 520), "the tub's edge leaves no corners on the walls");
  check(into.lengths.filter((l) => l !== null).length <= 1, "only walls that are still the same keep their numbers");
  const tubItem = (into.items ?? []).find((it) => it.kind === "tub");
  const tubWall = tubItem ? [into.corners[tubItem.wall], into.corners[(tubItem.wall + 1) % into.corners.length]] : [];
  check(!!tubItem && tubWall.every((c) => c.y > 560) && tubItem.to - tubItem.from > 0.9 && Math.abs(tubItem.depth - 125) < 20, `joined as a tub, it is a tub along the bottom wall, wall to wall, as deep as drawn (got ${JSON.stringify(tubItem)})`);
  check((ft.rooms[below].openings ?? []).length === 1 && (into.openings ?? []).length === 1, "the door on the room the tub joins stays on it");
  const built = buildFromRead(traceToRead(setLength(joined.state, joined.into, 0, "12'")));
  check(built.rooms.some((r) => r.symbols?.some((s) => s.type === "fixture" && s.fixtureType === "tub")), "and the build places a tub");
  check(joinRoom(foundToTrace([{ corners: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }] }], { width: 20, height: 20 }), 0) === null, "a shape with no room beside it is not joined");
}

/* ── Bare numbers on a sketch are feet (2026-11-27) ──────────────────────────────────────────── */

{
  const { readFromWire, wallLengthText } = mod;
  for (const [given, shown] of [["12", "12'"], ["18", "18'"], ["8.5", "8.5'"], ["144", '144"'], ["6'2", "6'2"], ["14'3\"", "14'3\""], ["", null], ["  ", null]]) {
    check(wallLengthText(given) === shown, `a wall's "${given}" is shown as ${shown} (got ${wallLengthText(given)})`);
  }
  // A bedroom drawn sideways with only bare numbers on it: 12 across, 18 along, an 8 ceiling.
  const wire = {
    kind: "hand", rotate: 270, ignored: [],
    rooms: [{
      name: "Bedroom", guess: "bedroom", ceiling: "8",
      corners: [{ x: 592, y: 268 }, { x: 1018, y: 266 }, { x: 1020, y: 894 }, { x: 634, y: 898 }],
      walls: [{ length: "12" }, { length: "" }, { length: "" }, { length: "18" }],
      openings: [], items: [],
    }],
  };
  const read = readFromWire(wire);
  check(read.rooms[0].walls[0].length === "12'" && read.rooms[0].walls[3].length === "18'" && read.rooms[0].ceiling === "8'", "the read carries the bare numbers as feet");
  const b = buildFromRead(read);
  const lens = b.walls.filter((w) => w.room === 0).map((w) => w.inches);
  check(near(lens[0], 144, 0.05) && near(lens[3], 216, 0.05), `the bedroom is 12' by 18', not drawn at no scale (got ${lens.map((x) => feetInches(x)).join(" / ")})`);
  check(near(lens[1], 216, 18) && near(lens[2], 144, 12), `its unwritten walls follow the drawing's scale (got ${feetInches(lens[1])}, ${feetInches(lens[2])})`);
  check(near(b.rooms[0].ceilingHeightFeet, 8, 1e-6), "and the bare ceiling is 8 feet");
}

/* ── Printed plans: Encircle and DocuSketch (2026-11-27) ───────────────────────────────────── */

{
  // Real reads of two printed plans (screenshots the owner sent): each room's inside sizes, a number on each
  // side of a shared wall, thick walls. Built as printed plans, neighbours keep their own corners.
  const { readToTrace, traceToRead } = mod;
  const kinds = (b) => b.questions.reduce((t, q) => ({ ...t, [q.kind]: (t[q.kind] ?? 0) + 1 }), {});
  const enc = fixture("encircle.model.json").read;
  check(enc.kind === "blueprint", "the Encircle plan is read as a printed plan");
  const e = buildFromRead(enc);
  // A printed plan is traced, not asked about (the owner, 11-27: "the questions are ridiculous and shouldnt be needed").
  check(e.questions.length === 0, `the Encircle plan asks nothing (got ${JSON.stringify(kinds(e))})`);
  const byName = (b, read, name) => read.rooms.findIndex((r) => r.name === name);
  const ew = (name, i) => e.walls.find((w) => w.room === byName(e, enc, name) && w.wall === i);
  // Each room's inside numbers, on shared wall lines: within a wall's thickness of what is written, both sides of one wall.
  for (const [name, i, inches] of [["Office", 0, 187], ["Office", 1, 133], ["Office", 4, 115], ["Rec Room", 0, 115], ["Rec Room", 8, 320], ["Furnace Room", 0, 113], ["Furnace Room", 1, 200], ["Furnace Room", 2, 107]]) {
    const w = ew(name, i);
    check(w && near(w.inches, inches, 6), `${name}'s ${feetInches(inches)} comes out within a wall's thickness (got ${w && feetInches(w.inches)})`);
  }
  // Rooms laid over each other (square feet inside two rooms at once, sampled every 2"): on the live build of
  // 2026-11-27 the Rec Room lay over a strip of the Office and the Furnace Room, as the closet's 3'6" was held on
  // the whole 7'7" run of wall beside it.
  const overlapSqFt = (b) => {
    const polys = b.rooms.map((r) => r.vertices);
    const xs = polys.flat().map((p) => p.x), ys = polys.flat().map((p) => p.y);
    const inside = (p, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], q = poly[j]; if (a.y > p.y !== q.y > p.y && p.x < ((q.x - a.x) * (p.y - a.y)) / (q.y - a.y) + a.x) c = !c; } return c; };
    let n = 0;
    for (let x = Math.min(...xs); x <= Math.max(...xs); x += 2) for (let y = Math.min(...ys); y <= Math.max(...ys); y += 2) if (polys.filter((poly) => inside({ x, y }, poly)).length > 1) n++;
    return (n * 4) / 144;
  };
  const encOver = overlapSqFt(e);
  check(encOver < 1, `the Encircle rooms share their walls, none laid over another (${encOver.toFixed(1)} sq ft shared; 43 on the build of 11-27)`);
  // The Office and Rec Room tops on one line, not stepped (the owner's phone test, 11-27).
  const tops = ["Office", "Rec Room"].map((n) => Math.min(...e.rooms[byName(e, enc, n)].vertices.map((v) => v.y)));
  check(Math.abs(tops[0] - tops[1]) < 0.5, `the Office and Rec Room tops are one wall line (${tops.map((t) => t.toFixed(1)).join(", ")})`);
  const recRoom = byName(e, enc, "Rec Room");
  const under = enc.rooms.findIndex((r) => !r.name && r.walls[2]?.length === "6'10\"");
  const w7 = e.walls.find((w) => w.room === recRoom && w.wall === 7);
  const u0 = e.walls.find((w) => w.room === under && w.wall === 0);
  check(w7.inches > 80, `the closet's 3'6" is not held on the Rec Room's whole 7'+ run (got ${feetInches(w7.inches)})`);
  check(near(u0.inches, 82, 3), `and the room under the stairs is its written 6'10", not squeezed to 3'8" (got ${feetInches(u0.inches)})`);
  // One door per doorway: the reader gives a door between two rooms in both (the owner saw them doubled).
  const doors = e.rooms.flatMap((r) => (r.symbols ?? []).filter((s) => s.type === "door"));
  check(doors.length === 4, `one door per doorway: office, furnace room, closet, outside (got ${doors.length})`);
  // The Office and Rec Room are one open space split by name: no wall between them, not a wall with a gap.
  check((e.rooms[byName(e, enc, "Office")].missingWalls ?? []).length === 1, "the Office is open to the Rec Room: a missing wall");
  // Windows left out, and said so: a plan gives no sill or height.
  check(e.rooms.every((r) => !(r.symbols ?? []).some((s) => s.type === "window")) && e.notes.some((n) => /windows? on the plan/.test(n)), `windows left out, with a note (${e.notes.join(" | ")})`);
  // Unnamed spaces take the reader's guess, not a question.
  check(e.rooms.every((r) => r.name && r.name.trim().length > 0), "every room has a name");
  // A second, fresh read of the same Encircle plan at the size the page now sends it (11-27, $0.10): it reads the
  // plan a little differently (no stairs room; the bottom closet a closet), and is traced the same way.
  const fresh = fixture("encircle-fresh.model.json").read;
  const ef = buildFromRead(fresh);
  check(ef.questions.length === 0, `a fresh read of the Encircle plan asks nothing (got ${JSON.stringify(kinds(ef))})`);
  check(overlapSqFt(ef) < 1, `and its rooms share their walls (${overlapSqFt(ef).toFixed(1)} sq ft shared)`);
  const ftops = ["Office", "Rec Room"].map((n) => Math.min(...ef.rooms[byName(ef, fresh, n)].vertices.map((v) => v.y)));
  check(Math.abs(ftops[0] - ftops[1]) < 0.5, "and the Office and Rec Room tops are one wall line");
  const ds = buildFromRead(fixture("docusketch.model.json").read);
  check(ds.questions.length === 0, `the DocuSketch plan asks nothing (got ${JSON.stringify(kinds(ds))})`);
  check(ds.rooms.length === 9, `and has all nine rooms (got ${ds.rooms.length})`);
  const dsOver = overlapSqFt(ds);
  check(dsOver < 1, `its rooms share their walls (${dsOver.toFixed(1)} sq ft shared)`);
  // Through the page's check and back, a printed plan is still built as one.
  const back = traceToRead(readToTrace(enc, { width: 487, height: 632 }));
  check(back.kind === "blueprint" && buildFromRead(back).questions.length === e.questions.length, "a printed plan stays printed through the check");
  check(traceToRead(readToTrace(spareRead, { width: 1, height: 1 })).kind === "hand", "and a hand sketch stays a hand sketch");
}

/* ── Door swings and stairs (2026-11-27) ───────────────────────────────────────────────────────── */

{
  const { doorOrientation, wallById } = mod;
  // A 12 x 10 room drawn upright (100 px a foot from the 12'), a door on its top wall, hinged and swinging as said.
  const roomWith = (opening, extra = {}) => ({
    version: 1, kind: "hand", rotate: 0, ignored: [],
    rooms: [{ name: "Bedroom", guess: "bedroom", ceiling: null,
      corners: [{ x: 0, y: 0 }, { x: 1200, y: 0 }, { x: 1200, y: 1000 }, { x: 0, y: 1000 }],
      walls: [{ length: "12'" }, { length: "10'" }, { length: null }, { length: null }],
      openings: [{ kind: "door", wall: 0, at: 0.5, size: null, orWall: null, sure: true, ...opening }], items: [], ...extra }],
  });
  // Where the hinge and the leaf land, in the built plan: the hinge's end of the wall, and the side the leaf sweeps.
  const placedDoor = (read) => {
    const b = buildFromRead(read);
    const room = b.rooms[0];
    const door = room.symbols.find((s) => s.type === "door");
    const wall = wallById(room, door.wallId);
    const o = doorOrientation(door, room);
    const ends = [wall.start ?? wall.a ?? wall.from, wall.end ?? wall.b ?? wall.to];
    return { o, wall, ends };
  };
  const plain = placedDoor(roomWith({}));
  check(!plain.o.hingeAtEnd && !plain.o.swingReversed, "a door drawn with no hinge or swing hangs at the wall's start and opens in, as before");
  const out = placedDoor(roomWith({ swing: "out" }));
  check(out.o.swingReversed, "a door drawn swinging to the far side opens out of the room");
  const startHinge = placedDoor(roomWith({ hinge: "start" }));
  const endHinge = placedDoor(roomWith({ hinge: "end" }));
  check(startHinge.o.hingeAtEnd !== endHinge.o.hingeAtEnd, "hinged at either end, the two come out on opposite jambs");
  // The read's "start" is the top-left corner: whichever way Scrivn winds the wall, the hinge is at the left jamb.
  const leftJamb = (p) => {
    const room = buildFromRead(roomWith(p)).rooms[0];
    const door = room.symbols.find((s) => s.type === "door");
    const vs = room.vertices;
    const k = vs.findIndex((v) => v.id === door.wallId);
    const a = vs[k], b = vs[(k + 1) % vs.length];
    const hinge = doorOrientation(door, room).hingeAtEnd ? b : a;
    return hinge.x < Math.max(a.x, b.x);
  };
  check(leftJamb({ hinge: "start" }) && !leftJamb({ hinge: "end" }), "the hinge is at the jamb the read named, in the plan itself");
  // Stairs: a room of its own, its way turned as the photo is turned upright.
  const flight = buildFromRead({ ...roomWith({}, { name: null, guess: "stairs", stairs: { travel: "right", way: "down" } }), rotate: 90 }).rooms[0];
  check(flight.stairs && flight.stairs.orientation === 90 && flight.stairs.direction === "down", `a flight drawn running right, in a photo turned a quarter, runs down the plan (got ${JSON.stringify(flight.stairs)})`);
  check(flight.name === "Stairs", "and is named Stairs");
  const guessed = buildFromRead(roomWith({}, { name: null, guess: "stairs" })).rooms[0];
  check(guessed.stairs && guessed.stairs.direction === "up", "a flight with no arrow still becomes stairs");
  check(buildFromRead(roomWith({})).rooms[0].stairs === null, "and a bedroom does not");
  // Real reads with swings and stairs (11-27, paid, the owner's OK). The Encircle plan: its stairs a flight open at both
  // ends, the Office and Rec Room one open space, the wall under the closet standing where only the flight meets the
  // room below, each doorway once, and nothing asked.
  const sw = fixture("encircle-swing3.model.json").read;
  const sb = buildFromRead(sw);
  check(sb.questions.length === 0, "the Encircle plan with swings and stairs asks nothing");
  const flightRoom = sb.rooms.find((r) => r.stairs);
  check(!!flightRoom && flightRoom.name === "Stairs", "its stairs are a flight of their own");
  const office = sb.rooms.find((r) => r.name === "Office");
  check((office.missingWalls ?? []).length === 1, "the Office is open to the Rec Room");
  const below = sb.rooms[sw.rooms.findIndex((r) => !r.name && r.guess !== "stairs" && r.guess !== "closet")];
  check(below && (below.missingWalls ?? []).length === 0, "the room below the flight keeps its wall: the flight's own open end is the opening");
  const swDoors = sb.rooms.flatMap((r) => (r.symbols ?? []).filter((x) => x.type === "door"));
  check(swDoors.length === 4 && swDoors.some((d) => d.flipX || d.flipY), `four doorways, drawn once, swinging as read (got ${swDoors.length})`);
  // The owner's bedroom sketch: its closet door read from both rooms, drawn once.
  const bd = buildFromRead(fixture("bedroom-swing.model.json").read);
  check(bd.rooms.flatMap((r) => (r.symbols ?? []).filter((x) => x.type === "door")).length === 2, "a hand sketch's doorway read from both rooms is drawn once");
}

/* ── Printed or not, told by the picture itself (2026-11-27) ─────────────────────────────────────── */

{
  const { flatColourShare, looksPrinted, overlapSquareFeet } = mod;
  // A plan made on a computer: a white page, a few dark walls. A photo of paper: every pixel a little different.
  const W = 200, H = 200;
  const plan = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x % 50 < 4 || y % 50 < 4) { const k = (y * W + x) * 4; plan[k] = plan[k + 1] = plan[k + 2] = 60; }
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const photo = new Uint8ClampedArray(W * H * 4);
  for (let k = 0; k < photo.length; k += 4) { const v = 180 + Math.floor(rnd() * 60); photo[k] = v; photo[k + 1] = v - 5 + Math.floor(rnd() * 10); photo[k + 2] = v - 15 + Math.floor(rnd() * 10); photo[k + 3] = 255; }
  check(looksPrinted(plan), `a flat, computer-made plan is printed (${(flatColourShare(plan) * 100).toFixed(0)}% in three colours)`);
  check(!looksPrinted(photo), `a grainy photo of paper is not (${(flatColourShare(photo) * 100).toFixed(0)}%)`);
  // The owner's own drop of his Encircle plan (11-27) was read as a hand sketch: bent walls, windows, questions. The same
  // read, as the page now sends it (printed), is traced: nothing asked, no windows, no rooms over each other.
  const asHand = fixture("encircle-as-hand.model.json").read;
  check(buildFromRead(asHand).questions.length > 10, "read as a hand sketch, the Encircle plan is a mess of questions");
  const fixed = buildFromRead({ ...asHand, kind: "blueprint" });
  check(fixed.questions.length === 0 && fixed.rooms.every((r) => !(r.symbols ?? []).some((x) => x.type === "window")), "told it is printed, it is traced: nothing asked, no windows");
  check(overlapSquareFeet(fixed.rooms) < 1 && !fixed.notes.some((n) => /on top of each other/.test(n)), "and its rooms sit side by side, with no warning");
  // Rooms laid over each other on a printed plan are said to be wrong, not drawn as right.
  const sq = (x, y, s) => ({ vertices: [{ x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s }] });
  check(Math.abs(overlapSquareFeet([sq(0, 0, 120), sq(60, 60, 120)]) - 25) < 1, "two 10' rooms overlapping by 5' x 5' share 25 sq ft");
}

/* ── Against the tape ───────────────────────────────────────────────────────────────────────── */

const tape = fixture("tape.json");

console.log(`\n${passed} passed, ${failed} failed`);
console.log("\nAgainst the owner's tape (the build from a correct read):");
score("Spare room", spare.rooms[0], tape.spare, feetInches);
score("Bathroom", bath.rooms[0], tape.bathroom, feetInches);
for (const [label, b] of [["Spare room", spare], ["Bathroom", bath]]) {
  console.log(`\n  ${label}: ${b.questions.length} questions: ${b.questions.map((q) => q.kind).join(", ")}`);
  console.log(`  placed: ${b.placed.map((p) => `${p.what} ${p.size} (${p.source})`).join("; ")}`);
}

if (writeTo) {
  mkdirSync(writeTo, { recursive: true });
  writeFileSync(join(writeTo, "spare.sketch.json"), JSON.stringify({ rooms: spare.rooms }, null, 1));
  writeFileSync(join(writeTo, "bathroom.sketch.json"), JSON.stringify({ rooms: bath.rooms }, null, 1));
  console.log(`\nWrote the built sketches to ${writeTo}`);
}
if (failed) process.exit(1);
