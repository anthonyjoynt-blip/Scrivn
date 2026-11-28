/**
 * What the model is asked when it reads a photo of a hand-drawn sketch, and the shape it answers in
 * (2026-11-05). The answer is a `HandSketchRead` (lib/handSketch.ts) once `readFromWire` has turned
 * its stand-ins back into nulls.
 *
 * Like the extraction schema (lib/schema.ts), the wire shape has no union types: Structured
 * Outputs caps union-typed fields per request. "Not written" is "" for text, -1 for a wall index,
 * and UNKNOWN for a guess, and `readFromWire` is the one place that knows it.
 */
import type { DrawnItemKind, DrawnOpeningKind, DrawnRoomGuess, HandSketchRead } from "./handSketch";

const OPENING_KINDS: DrawnOpeningKind[] = ["door", "window", "opening", "bifold", "sliding", "pocket"];
const ITEM_KINDS: DrawnItemKind[] = ["vanity", "toilet", "tub", "shower", "sink", "cabinet", "fridge", "range", "furnace", "waterHeater"];
const GUESSES: DrawnRoomGuess[] = ["bedroom", "bathroom", "closet", "kitchen", "living", "hall", "laundry", "utility", "office", "stairs", "room"];
const UNKNOWN = "UNKNOWN";

export const HAND_SKETCH_SYSTEM = `You read photos of floor sketches drawn by restoration estimators, usually by hand on paper, and report exactly what is drawn and written, so a program can rebuild the rooms at their real size. You never estimate a size: the program does that from the numbers written on the paper. Your job is to say which lines make which walls, and which written number belongs to which wall.

COORDINATES. Give every point in pixels of the image exactly as you are given it (x right, y down, origin top left), even when the drawing is sideways. Separately, "rotate" is how many degrees clockwise the image must turn for the writing to read upright (0, 90, 180 or 270).

ROOMS. Each enclosed space is a room: its corners in order around it, following the drawn lines, one corner wherever a wall changes direction. Corners where a line just wobbles are not corners. walls[i] is the wall from corners[i] to corners[i+1]; the last wall closes back to corners[0], so walls has exactly as many entries as corners. A small space drawn against a room — a closet behind an angled wall, a pantry — is a room of its own; give the corners it shares with its neighbour the SAME coordinates in both rooms. A drawn line that overshoots a corner is not a wall.

WALL LENGTHS. For each wall, the number written against it, copied exactly as written (14'3, 4'11", 8'3, 144 1/2"), or "" when none is. A number belongs to the wall it is written beside and parallel to; when it sits between two walls, give it to the nearer one. A number written inside a room away from its walls, or marked C or ceiling, is the ceiling height, not a wall. Anything crossed out or scribbled over is not used: list it under "ignored". Never invent or compute a number that is not written.

OPENINGS, on the wall they are drawn on:
- a door: a gap with a swing arc, or a short line drawn diagonally into the room from a point on a wall. When that point is at a corner, the door is on the wall the point sits on; if it could equally be the other wall at that corner, give that one as orWall (otherwise -1).
- a window: a window drawn in the wall, ticks marking a span of wall with "window" or "w" written by it, or a written size like 5'9 x 2'9.
- "opening" for a cased opening with no door; bifold, sliding or pocket when drawn or written so.
- Each named area is a room of its own, as named, even where two named areas are one open space with no wall drawn between them (a printed plan splits a space so). The side two such rooms share is then an "opening" on that wall with size "", given in both rooms.
For a swinging door, "hinge" is the end of the opening the door hangs from (where its leaf line and arc start, or the point a diagonal door line is drawn from): "start" when that end is nearer corners[wall], "end" when nearer corners[wall + 1]. "swing" is "in" when the arc or leaf is drawn on this room's side of the wall, "out" when it is drawn on the far side. Give "" for either when it is not drawn, and for anything but a swinging door.
"at" is the centre of the opening as a fraction 0 to 1 along the wall from corners[wall]. "size" is the size written for it, exactly as written, or "". "sure" is false when it may not be an opening at all — a wall drawn over heavily or scribbled, a mark you cannot be sure of — and say what you saw in "note".

ITEMS. Fixtures drawn against a wall: vanity (also a bathroom sink cabinet), toilet, tub, shower, sink, cabinet, fridge, range, furnace, waterHeater. "from" and "to" are where it starts and ends, as fractions 0 to 1 along the wall from corners[wall]; "depth" is how far it is drawn out from that wall, in pixels. "label" is the word written on it, or "". "size" only if a size is written for it, else "".

STAIRS. A flight of stairs (a run of parallel tread lines, often with an arrow or UP / DN) is a room of its own, even where one end is open to the room beside it: its corners go round the flight, and its guess is "stairs". Its "stairs" gives which way the flight runs in the image as it is (the way the arrow points, or the climb UP is written along): "travel" right, down, left or up, and "way" "up" or "down" as marked, else "". For any other room, "stairs" has travel "" and way "".

NAMES. "name" is the room's name only if written in it, else "". "guess" is what the drawing suggests the room is (a tub and a toilet: bathroom; a closet off a room with a window and a door: bedroom), or ${UNKNOWN}.

"kind" is "hand" for a hand drawing and "blueprint" for a printed plan. Under "ignored", list writing you read but did not use, briefly.`;

export function handSketchUserMessage(width: number, height: number): string {
  return `The photo is ${width} x ${height} pixels. Read the sketch in it.`;
}

const point = { type: "object", additionalProperties: false, required: ["x", "y"], properties: { x: { type: "number" }, y: { type: "number" } } };

export const HAND_SKETCH_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "rotate", "rooms", "ignored"],
  properties: {
    kind: { type: "string", enum: ["hand", "blueprint"] },
    rotate: { type: "integer", enum: [0, 90, 180, 270] },
    rooms: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "guess", "corners", "walls", "ceiling", "openings", "items", "stairs"],
        properties: {
          name: { type: "string" },
          guess: { type: "string", enum: [...GUESSES, UNKNOWN] },
          corners: { type: "array", items: point },
          walls: { type: "array", items: { type: "object", additionalProperties: false, required: ["length"], properties: { length: { type: "string" } } } },
          ceiling: { type: "string" },
          stairs: {
            type: "object",
            additionalProperties: false,
            required: ["travel", "way"],
            properties: { travel: { type: "string", enum: ["right", "down", "left", "up", ""] }, way: { type: "string", enum: ["up", "down", ""] } },
          },
          openings: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "wall", "at", "size", "orWall", "sure", "note", "hinge", "swing"],
              properties: {
                kind: { type: "string", enum: OPENING_KINDS },
                wall: { type: "integer" },
                at: { type: "number" },
                size: { type: "string" },
                orWall: { type: "integer" },
                sure: { type: "boolean" },
                note: { type: "string" },
                hinge: { type: "string", enum: ["start", "end", ""] },
                swing: { type: "string", enum: ["in", "out", ""] },
              },
            },
          },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "label", "wall", "from", "to", "depth", "size"],
              properties: {
                kind: { type: "string", enum: ITEM_KINDS },
                label: { type: "string" },
                wall: { type: "integer" },
                from: { type: "number" },
                to: { type: "number" },
                depth: { type: "number" },
                size: { type: "string" },
              },
            },
          },
        },
      },
    },
    ignored: { type: "array", items: { type: "string" } },
  },
};

/**
 * What a printed plan alone is asked besides (2026-11-28): the size written in each room, which the pixel trace
 * (lib/handSketchPlanTrace.ts) checks its scale against. Kept out of the hand-sketch prompt and schema so a photo of a
 * hand drawing is read exactly as before the trace; the page says which it sends (lib/handSketchPrinted.ts).
 */
const PRINTED_SIZES = `SIZES. A printed plan often writes a room's size in it under its name, two lengths ("12'6\" x 13'0\""). "size" is that, copied exactly as written, or "" when none is written. It is not a wall's number and not the ceiling, and it is not listed under "ignored".`;
const KIND_LINE = `\n\n"kind" is "hand"`;

export const PRINTED_PLAN_SYSTEM = HAND_SKETCH_SYSTEM.replace(KIND_LINE, `\n\n${PRINTED_SIZES}${KIND_LINE}`);

type SchemaNode = { required: string[]; properties: Record<string, unknown> } & Record<string, unknown>;
const handRooms = (HAND_SKETCH_SCHEMA.properties as { rooms: { items: SchemaNode } }).rooms;
export const PRINTED_PLAN_SCHEMA: Record<string, unknown> = {
  ...HAND_SKETCH_SCHEMA,
  properties: {
    ...(HAND_SKETCH_SCHEMA.properties as Record<string, unknown>),
    rooms: {
      ...handRooms,
      items: { ...handRooms.items, required: [...handRooms.items.required, "size"], properties: { name: handRooms.items.properties.name, size: { type: "string" }, ...handRooms.items.properties } },
    },
  },
};

/** The reader's prompt and answer shape: a printed plan's (with room sizes) or a hand sketch's (unchanged). */
export function readerPrompt(printed: boolean): { system: string; schema: Record<string, unknown> } {
  return printed ? { system: PRINTED_PLAN_SYSTEM, schema: PRINTED_PLAN_SCHEMA } : { system: HAND_SKETCH_SYSTEM, schema: HAND_SKETCH_SCHEMA };
}

interface WireRoom {
  name: string;
  guess: DrawnRoomGuess | typeof UNKNOWN;
  corners: { x: number; y: number }[];
  walls: { length: string }[];
  ceiling: string;
  openings: { kind: DrawnOpeningKind; wall: number; at: number; size: string; orWall: number; sure: boolean; note: string; hinge?: "start" | "end" | ""; swing?: "in" | "out" | "" }[];
  items: { kind: DrawnItemKind; label: string; wall: number; from: number; to: number; depth: number; size: string }[];
  /** Absent from answers recorded before 2026-11-27. */
  stairs?: { travel: "right" | "down" | "left" | "up" | ""; way: "up" | "down" | "" };
  /** The size written in the room on a printed plan; absent from answers recorded before the trace (2026-11-27). */
  size?: string;
}

export interface HandSketchWire {
  kind: "hand" | "blueprint";
  rotate: 0 | 90 | 180 | 270;
  rooms: WireRoom[];
  ignored: string[];
}

const text = (s: string): string | null => (s.trim() === "" ? null : s.trim());

/**
 * A wall's or a ceiling's number as the program reads it. Estimators often write a bare number on a
 * sketch (12, 18) meaning feet, and the reader copies it as written; with no mark it parsed as no size
 * at all, so a sketch whose every number was bare came out at no scale (2026-11-27). A bare number
 * under 100 is feet and is shown with its mark (12 -> 12'); 100 or more is inches (144 -> 144").
 */
export function wallLengthText(s: string): string | null {
  const t = text(s);
  if (t === null) return null;
  const bare = t.match(/^(\d+(?:\.\d+)?)$/);
  if (!bare) return t;
  return Number(bare[1]) < 100 ? `${bare[1]}'` : `${bare[1]}"`;
}

/** The model's answer as a read: stand-ins back to nulls, out-of-range walls dropped. */
export function readFromWire(wire: HandSketchWire): HandSketchRead {
  return {
    version: 1,
    kind: wire.kind,
    rotate: wire.rotate,
    ignored: wire.ignored,
    rooms: wire.rooms.map((r) => {
      const n = r.corners.length;
      const onWall = (w: number) => Number.isInteger(w) && w >= 0 && w < n;
      return {
        name: text(r.name),
        guess: r.guess === UNKNOWN ? null : r.guess,
        corners: r.corners,
        // A walls list that disagrees with the corners in length is padded or cut to match: a
        // missing number is only a missing number.
        walls: Array.from({ length: n }, (_, i) => ({ length: wallLengthText(r.walls[i]?.length ?? "") })),
        ceiling: wallLengthText(r.ceiling),
        openings: r.openings
          .filter((o) => onWall(o.wall))
          .map((o) => ({
            kind: o.kind,
            wall: o.wall,
            at: o.at,
            size: text(o.size),
            orWall: onWall(o.orWall) && o.orWall !== o.wall ? o.orWall : null,
            sure: o.sure,
            ...(text(o.note) ? { note: o.note } : {}),
            ...(o.hinge ? { hinge: o.hinge } : {}),
            ...(o.swing ? { swing: o.swing } : {}),
          })),
        items: r.items.filter((it) => onWall(it.wall)).map((it) => ({ kind: it.kind, label: text(it.label), wall: it.wall, from: it.from, to: it.to, depth: it.depth, size: text(it.size) })),
        ...(r.stairs?.travel ? { stairs: { travel: r.stairs.travel, way: r.stairs.way || null } } : {}),
        ...(text(r.size ?? "") ? { size: text(r.size ?? "") } : {}),
      };
    }),
  };
}
