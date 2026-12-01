import type { ClaimInfo } from "./claimInfo";
import { claimTravelPathLine, isWaterNotApplicable, waterScaleLabel } from "./claimInfo";
import type { BricABracData } from "./bricABrac";
import { BOX_ITEMS, CONTENT_SIZE_OPTIONS } from "./bricABrac";
import type { ContentsTM } from "./contentsTM";
import { CONSUMABLE_ITEMS, DISPOSAL_OPTIONS } from "./contentsTM";
import { buildContentCleaningSection } from "./contentCleaning";
import type { DGIGData } from "./dgig";
import { DRYING_CLASS_OPTIONS } from "./dgig";
import { isDGIG } from "./insurers";
import { lossTypeLabel } from "./claimInfo";
import { baseboardFinishLine, ceilingPaintLine, ceilingQuantity, fractionLabel, primingLine } from "./paintDerivation";
import type { ApplianceType, CeilingRecord, DoorRecord, FlooringRecord, Room, WallRecord, WaterLossExtraction, UnscopedItem } from "./types";
import { disposalLine, recommendDisposal, type RoomAreasByName } from "./debris";
import type { ExteriorScopeLines } from "./exterior";
import { APPLIANCE_LABEL, applianceDetail, DOOR_STYLE_LABEL, emptyLoss, isRepairOnly, isInjectionEquipment, SUBFLOOR_LABEL, TRIM_KIND_LABEL, unscopedWording, WINDOW_COVERING_LABEL, WINDOW_CLEANING_SIZE_LABEL, WINDOW_CLEANING_SIZES } from "./types";

/**
 * Trade work orders — the crew-facing counterpart to the estimator-facing scope document.
 *
 * Rendered entirely client-side from data that already exists (the completed extraction, the
 * contents models, the DGIG form). There is deliberately no API call here: every line is a
 * re-presentation of something already captured, so generating a work order can never re-run
 * extraction or cost a claim against the usage cap.
 *
 * Trade assignment is a static lookup below, NOT an extracted field. Adding a `trade` property to
 * the record types would mean growing the extraction schema, which is already at Structured
 * Outputs' compiled-grammar ceiling — see lib/schema.ts.
 *
 * Categories with no live extraction path (outlets, light fixtures, electrical panel, wall tile,
 * stairs, most plumbing fixtures) simply produce no lines. That's expected: extraction never
 * populates them, so there is nothing to route.
 */
export type Trade = "MITIGATION_DEMO" | "DRYWALL" | "PAINTING" | "FINISH_CARPENTRY" | "ROOFING" | "SIDING" | "CONTENTS_PACK_OUT" | "CONTENTS_PACK_BACK";

export const TRADE_LABEL: Record<Trade, string> = {
  MITIGATION_DEMO: "Mitigation & Demo",
  DRYWALL: "Drywall",
  PAINTING: "Painting",
  FINISH_CARPENTRY: "Finish Carpentry",
  ROOFING: "Roofing",
  SIDING: "Siding, Soffit & Eavestrough",
  CONTENTS_PACK_OUT: "Contents Pack Out",
  CONTENTS_PACK_BACK: "Contents Pack Back",
};

/** Which contents model the claim used — decides whether Pack Back is offerable at all. */
export type ContentsApproach = "TM" | "BRIC_A_BRAC";

/**
 * The trades worth offering for this claim, filtered by which phases are actually being scoped.
 *
 * Pack Back is the one conditional that isn't purely phase-based: the Time & Material model has an
 * explicit `packBackHours` field, so a pack-back order has real content. The bric-a-brac model has
 * no equivalent — it counts boxes and rooms, with nothing describing the return trip. Offering it
 * there would mean inventing hours, so it isn't offered.
 *
 * The in-house Repair crews are offered only when their sheet has a line on it, given `sheets` (the
 * claim page always passes it). A laminate-and-cabinets kitchen offered a Drywall order with nothing
 * to do on it (owner, 2026-11-10).
 */
export function availableTrades(claim: ClaimInfo, contentsApproach: ContentsApproach, exterior: ExteriorScopeLines | null = null, sheets?: RepairSheetInputs): Trade[] {
  const phases = claim.scopePhases;
  const trades: Trade[] = [];
  if (phases.includes("EMERGENCY")) trades.push("MITIGATION_DEMO");
  if (phases.includes("REPAIR")) trades.push(...IN_HOUSE_REPAIR.filter((trade) => !sheets || repairSheetBody(trade, sheets).length > 0));
  /*
    The exterior's two crews (2026-10-12), offered only when the sketch's exterior has something in
    scope for them - the lines are the whole order, so with none there is nothing to hand a crew.
  */
  if (phases.includes("REPAIR") && exterior) {
    if (exterior.roofing.length > 0) trades.push("ROOFING");
    if (exterior.siding.length > 0) trades.push("SIDING");
  }
  if (phases.includes("CONTENTS")) {
    trades.push("CONTENTS_PACK_OUT");
    if (contentsApproach === "TM") trades.push("CONTENTS_PACK_BACK");
  }
  return trades;
}

/** Why a trade the PM might expect isn't listed — shown under the selector rather than leaving a silent gap. */
export function unavailableTradeNote(claim: ClaimInfo, contentsApproach: ContentsApproach, sheets?: RepairSheetInputs): string | null {
  const notes: string[] = [];
  if (claim.scopePhases.includes("CONTENTS") && contentsApproach === "BRIC_A_BRAC") {
    notes.push("Contents Pack Back isn’t offered for a bric-a-brac contents scope — that model records boxes and room sizes, with no pack-back hours to build an order from. Use the Time & Material contents approach if you need one.");
  }
  if (sheets && claim.scopePhases.includes("REPAIR")) {
    const idle = IN_HOUSE_REPAIR.filter((trade) => repairSheetBody(trade, sheets).length === 0).map((trade) => TRADE_LABEL[trade]);
    if (idle.length > 0) {
      const names = idle.length === 1 ? idle[0] : `${idle.slice(0, -1).join(", ")} and ${idle[idle.length - 1]}`;
      notes.push(`${names} ${idle.length === 1 ? "isn’t" : "aren’t"} offered — there is nothing on this claim for ${idle.length === 1 ? "that crew" : "those crews"}.`);
    }
  }
  return notes.length > 0 ? notes.join(" ") : null;
}

/** The parts of a claim the in-house Repair sheets are built from. */
export interface RepairSheetInputs {
  extraction: WaterLossExtraction | null;
  /** Wall areas marked out on the sketch — see `PaintableWallAreas`. */
  paintableWallSF?: PaintableWallAreas;
}

/** Drywall, Painting and Finish Carpentry: the crews whose sheets are built room by room from the tree. */
const IN_HOUSE_REPAIR: Trade[] = ["DRYWALL", "PAINTING", "FINISH_CARPENTRY"];

/** One in-house Repair crew's room lines — the same lines its sheet is built from, so the two cannot disagree. */
function repairSheetBody(trade: Trade, sheets: RepairSheetInputs): string[] {
  const extraction = sheets.extraction;
  if (!extraction) return [];
  if (trade === "DRYWALL") return drywallBody(extraction);
  if (trade === "PAINTING") return paintingBody(extraction, sheets.paintableWallSF);
  if (trade === "FINISH_CARPENTRY") return finishCarpentryBody(extraction);
  return [];
}

// ---- shared rendering helpers ----------------------------------------------------------------

/** Non-empty lines only — keeps every builder from repeating the same filter. */
function lines(...parts: (string | null | undefined)[]): string[] {
  return parts.filter((p): p is string => typeof p === "string" && p.trim() !== "");
}

/**
 * Generic enum → prose. Fine for values that are ordinary words (VINYL, CARPET, FIBERGLASS_BATT);
 * anything containing an acronym needs an explicit label below, since this would render MDF as
 * "Mdf" on a sheet a trade actually reads.
 */
function titleCase(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " ");
}

/**
 * "Fiberglass batt R20" — the type in natural case, the R-value after it when one was given.
 *
 * The R-value only ever appears on the INSTALL line. The gap-check asks for it, and until the
 * Repair half existed it was stored and rendered nowhere: the removal line has no use for it, and
 * the replacement line it is a spec of did not exist.
 */
function insulationSpec(type: string | null, rValue: string | null): string | null {
  const material = type ? titleCase(type) : null;
  if (material && rValue) return `${material} ${rValue}`;
  return material ?? rValue;
}

/** Explicit labels where title-casing would mangle an acronym or read awkwardly. */
const BASEBOARD_MATERIAL_LABEL: Record<string, string> = {
  MDF: "MDF",
  SOLID_WOOD: "Solid wood",
  VINYL_PVC_COMPOSITE: "Vinyl/PVC composite",
};

/** Ordinary words for the trade sheet — title-casing would give "Built in oven" and "Range hood". */

const CEILING_TYPE_LABEL: Record<string, string> = {
  DRYWALL_PLASTER: "Drywall/plaster",
  SUSPENDED_TILE: "Suspended tile",
};

/**
 * Extent for a flooring record — the crew needs scale, not the estimator's exact spec.
 *
 * Removal and lift are different quantities on the same record shape, and only one of them is ever
 * set: a floor being torn out has `removalSF`, a carpet being lifted to get at the pad has
 * `carpetLiftSF`. Removal is checked first because it is the one that applies to every flooring
 * type; before it existed, a vinyl or laminate tear-out reached the crew with no scale at all.
 */
function flooringExtent(f: FlooringRecord): string | null {
  if (f.removalSF !== null) return `${f.removalSF} SF`;
  if (f.carpetLiftSF !== null) return `${f.carpetLiftSF} SF`;
  const fraction = fractionLabel(f.removalFraction ?? f.carpetLiftFraction);
  return fraction ? `${fraction} of the room` : null;
}

/*
  Shared with the scope document via `ceilingQuantity` — a bare "120 SF" on a line that never names
  its surface is the one an estimator has to come back and ask about, and the fraction branch had
  always said "of the ceiling" while the measured branch did not.
*/
/** How far a wall's drywall cut runs: the length, else the share, else the walls named, else "perimeter". */
function cutRunExtent(w: WallRecord): string {
  if (w.cutRunFt !== null) return `${w.cutRunFt} LF`;
  return fractionLabel(w.cutRunFraction) ?? (w.cutRunWalls === "EXTERIOR" ? "exterior walls" : "perimeter");
}

function ceilingExtent(c: CeilingRecord): string | null {
  if (c.replaceSF === null && c.replaceFraction === null) return null;
  return ceilingQuantity(c);
}

/** The PM's words with a capital letter, and nothing else done to them. */
function sentenceCase(text: string): string {
  const t = text.trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Unscoped items placed in a phase — DROPPED and undecided ones reach no sheet. */
function unscopedFor(room: Room, phase: "EMERGENCY" | "REPAIR"): UnscopedItem[] {
  return room.unscoped.filter((u) => u.disposition === "BOTH" || u.disposition === phase);
}

/**
 * Appliances coming out. One already sitting in the hall is not detached again; `action` null reads
 * as DETACH_AND_RESET, the ordinary job. No remove-and-replace form: that is not restoration's work.
 */
function applianceOffLines(room: Room): string[] {
  return room.appliances.filter((a) => a.action !== "RESET_ONLY").map((a) => bullet(`Detach ${APPLIANCE_LABEL[a.type]}`, applianceDetail(a), null));
}

/** Cabinet hardware, the cabinets with any shoring, and the countertop, coming off. */
function cabinetryOffLines(room: Room): string[] {
  const items: string[] = [];
  for (const h of room.cabinetHardware) {
    if (h.action === "RESET_ONLY") continue;
    items.push(bullet(h.action === "REMOVE_AND_REPLACE" ? "Remove cabinet hardware" : "Detach cabinet hardware", h.location || null, null));
  }
  for (const c of room.cabinetry) {
    items.push(bullet(c.action === "DETACH_AND_RESET" ? "Detach cabinetry" : "Remove cabinetry", c.location, null));
    /*
      Its own line, and its own labour: a sink run where the counter and sink stay put has to be
      held up while the base is out. One line covering install and strike, which is how it prices.
    */
    if (c.shoringRequired === true) items.push(bullet("Shore countertop while cabinetry is out", c.location, null));
  }
  for (const c of room.countertops) items.push(bullet(c.action === "DETACH_AND_RESET" ? "Detach countertop" : "Remove countertop", null, null));
  return items;
}

/** "Action – detail – extent", skipping whichever parts are unknown. */
function bullet(...parts: (string | null | undefined)[]): string {
  return `    - ${parts.filter((p) => p && p !== "").join(" – ")}`;
}

/**
 * The header every work order carries. PM phone comes from the claim, which defaults it from the
 * profile; it still renders as a blank line when there is none, so a crew can see it is missing
 * rather than assume there was never a number.
 */
function header(claim: ClaimInfo, trade: Trade): string {
  const lossType = lossTypeLabel(claim) ?? "—";
  const catClass =
    claim.lossType === "WATER"
      ? `Category ${waterScaleLabel(claim.waterCategory) || "—"} / Class ${waterScaleLabel(claim.waterClass) || "—"}`
      : "Category N/A / Class N/A";

  return [
    `WORK ORDER — ${TRADE_LABEL[trade].toUpperCase()}`,
    "",
    `Job: ${claim.jobNumber || "—"} – ${claim.customerName || "—"}`,
    `Address: ${claim.address || "—"}`,
    `Loss type: ${lossType}`,
    `${catClass}`,
    `Project manager: ${claim.pmName || "—"}`,
    `PM phone: ${claim.pmPhone || "—"}`,
    "",
  ].join("\n");
}

/**
 * Identical on every work order, unconditionally. These are safety and process instructions for the
 * crew, not scope — they don't vary by trade and must never be filtered out by a builder that
 * happens to produce no line items.
 */
const STANDING_NOTES = [
  "Contact the PM before doing any work outside what's listed here, and immediately if unexpected conditions or additional damage are found.",
  "Wear appropriate PPE at all times.",
  "Take photos before and after work.",
  "Complete all required paperwork.",
  // Every crew, not three of them (owner, 2026-11-10). It was on Drywall, Painting and Finish
  // Carpentry only, so the Mitigation & Demo and contents sheets said nothing about leaving the site clean.
  "Clean up thoroughly at the end of each day.",
];

/**
 * Notes that belong to one trade, added under the standing ones.
 *
 * These are the things a crew is expected to do that no scoped line item says out loud —
 * protection, clean-up, and the checks that have to happen before an install rather than after it.
 * They live here rather than being repeated per room because they are true of the whole visit.
 *
 * Some are conditional on the work actually containing what they describe: a carpentry order for
 * doors only should not carry notes about baseboard. `rooms` is what decides that — rooms rather
 * than the whole extraction because the contents trades have no extraction to hand at all.
 */
/**
 * What to call a door on a crew sheet.
 *
 * Plain "door" for an ordinary swing one and for any nobody has described — a style nobody stated is
 * silence, not evidence of a swing door, and inventing the word would be as wrong as omitting it
 * from a pocket.
 */
function doorNoun(d: DoorRecord): string {
  return d.doorStyle && d.doorStyle !== "SWING" ? `${DOOR_STYLE_LABEL[d.doorStyle]} door` : "door";
}

function tradeNotes(trade: Trade, rooms: Room[]): string[] {
  const installsBaseboard = rooms.some((room) =>
    room.baseboard.some((b) => b.action === "REMOVE_AND_REPLACE" || b.action === "SHOE_MOLD_ONLY"),
  );

  /*
    Repair work the PM placed but nobody has assigned to a trade — the app cannot know whether
    "replace two outlets" is the drywaller's problem. Emergency has one crew and carries its items
    as room lines; Repair has three sheets, so the list rides on each of them as a note, where the
    PM sees it whichever sheet they hand out, until it is assigned.
  */
  const unassigned = rooms.flatMap((room) => unscopedFor(room, "REPAIR").map((u) => `Also on this claim, trade not yet assigned: ${sentenceCase(unscopedWording(u, "REPAIR"))} (${room.roomName}).`));

  switch (trade) {
    case "DRYWALL":
      return [
        "Mask and protect flooring, contents and adjacent finishes from drywall dust before starting.",
        ...unassigned,
      ];

    case "PAINTING":
      return [
        "Mask and protect flooring, contents and adjacent finishes before starting.",
        "Confirm colours with the PM before starting, and check whether samples are needed. Pick up materials if required.",
        ...unassigned,
      ];

    case "ROOFING":
      return [
        "Confirm the shingle, colour and number of layers to tear off with the PM before starting.",
        "Protect landscaping, windows and anything below the eaves; magnet-sweep for nails at the end of each day.",
        "Report any soft or rotted decking to the PM before covering it.",
      ];

    case "SIDING":
      return [
        "Confirm the profile and colour with the PM before ordering.",
        "Protect landscaping and windows.",
        "Report any damaged sheathing or wet framing to the PM before covering it.",
      ];

    case "FINISH_CARPENTRY":
      return [
        ...(installsBaseboard
          ? [
              "Confirm the exact baseboard profile and colour with the PM before installing — check samples where the existing profile is not obvious.",
              "Fill nail holes.",
            ]
          : []),
        ...unassigned,
      ];

    default:
      return [];
  }
}

/**
 * The crew sheet's line for the travel path (owner, 2026-12-01): "it can go on as a general 'protect
 * walking path to work area' on all". Every sheet with work on it carries it under General when the
 * PM said the path needs protecting — no length; the length is the estimator's, on the scope. Not
 * roofing or siding, whose crews work outside (owner, same day: "take it off roofing and siding").
 */
export const WALKWAY_LINE = "Protect walking path to work area";

/**
 * `general` added under the sheet's General heading: at the end of the one it already has (Mitigation
 * & Demo's, after the bin), else as a General block of its own at the bottom. A sheet with nothing on
 * it is left saying so — a crew that is not going has no path to protect.
 */
function withGeneral(body: string[], general: string[]): string[] {
  if (body.length === 0 || general.length === 0) return body;
  const items = general.map((line) => `    - ${line}`);
  const at = body.indexOf("  General");
  if (at < 0) return [...body, "", "  General", ...items];
  const end = body.indexOf("", at);
  return end < 0 ? [...body, ...items] : [...body.slice(0, end), ...items, ...body.slice(end)];
}

/** Wraps a trade's room sections into a finished document, or a clear "nothing scoped" body. */
function assemble(claim: ClaimInfo, trade: Trade, sections: string[], rooms: Room[] = [], general: string[] = []): string {
  const body = withGeneral(sections, general);
  const content = body.length > 0 ? body.join("\n") : "    (No items scoped for this trade on this claim.)";
  const notes = ["", "Notes", ...[...STANDING_NOTES, ...tradeNotes(trade, rooms)].map((n) => `    - ${n}`)].join("\n");
  return `${header(claim, trade)}${content}\n${notes}\n`;
}

/** The exterior's lines as a crew sheet's one section, headed the way the scope heads them. */
function exteriorSection(lines: string[]): string[] {
  return lines.length === 0 ? [] : ["  Exterior", ...lines.map((line) => `    - ${line}`)];
}

/** Groups per-room output, dropping rooms that produced nothing for this trade. */
function roomSections(extraction: WaterLossExtraction, perRoom: (room: Room) => string[]): string[] {
  const out: string[] = [];
  for (const room of extraction.rooms) {
    const items = perRoom(room);
    if (items.length === 0) continue;
    if (out.length > 0) out.push("");
    out.push(`  ${room.roomName}`, ...items);
  }
  return out;
}

// ---- Mitigation & Demo ------------------------------------------------------------------------

/**
 * For a DGIG claim this reads `dgigData` rather than the extraction, matching the scope document's
 * Emergency section — that insurer's emergency work is captured as labour hours on its own form,
 * and the extracted records describe the repair side only.
 */
function buildMitigationDemo(claim: ClaimInfo, extraction: WaterLossExtraction, dgigData: DGIGData | null, roomAreas: RoomAreasByName = {}, walkway: string[] = []): string {
  if (isDGIG(claim.insurer) && dgigData) {
    const body: string[] = [];
    const general = lines(
      dgigData.pmInspectionHours && `    - Labor – PM inspection – ${dgigData.pmInspectionHours} hrs`,
      dgigData.travelHours && `    - Labor – travel – ${dgigData.travelHours} hrs`,
      dgigData.equipmentMonitoringHours && `    - Labor – equipment monitoring – ${dgigData.equipmentMonitoringHours} hrs`,
      dgigData.disposalType && `    - Disposal – ${DISPOSAL_OPTIONS.find((o) => o.value === dgigData.disposalType)?.label ?? ""}`,
    );
    if (general.length > 0) body.push("  General", ...general);

    for (const room of dgigData.rooms) {
      const items = lines(
        room.tearOutHours && `    - Tear out – ${room.tearOutHours} hrs${room.tearOutDescription ? ` – ${room.tearOutDescription}` : ""}`,
        !room.tearOutHours && room.tearOutDescription ? `    - Tear out – ${room.tearOutDescription}` : null,
        room.contentManipulationHours && `    - Content manipulation – ${room.contentManipulationHours} hrs`,
        room.waterExtractionHours && `    - Water extraction – ${room.waterExtractionHours} hrs`,
        room.cleaningHours && `    - Cleaning – ${room.cleaningHours} hrs`,
        room.dryingClass && `    - Drying class ${room.dryingClass} – ${DRYING_CLASS_OPTIONS.find((o) => o.value === room.dryingClass)?.description ?? ""}`,
        room.antimicrobial
          ? `    - Antimicrobial application${room.antimicrobialSF ? ` – ${room.antimicrobialSF} SF` : room.antimicrobialExtent === "FULL_FLOOR" ? " – full floor" : room.antimicrobialExtent === "PARTIAL_FLOOR" ? " – partial area of the floor" : ""}`
          : null,
        room.otherNotes && `    - ${room.otherNotes}`,
      );
      if (items.length === 0) continue;
      if (body.length > 0) body.push("");
      body.push(`  ${room.roomName || "Room"}`, ...items);
    }
    return assemble(claim, "MITIGATION_DEMO", body);
  }

  const body = roomSections(extraction, (room) => {
    const items: string[] = [];

    for (const f of room.flooring) {
      // Phase EMERGENCY or BOTH or unstated all have an emergency portion; only explicit REPAIR doesn't.
      if (f.phase === "REPAIR") continue;
      if (f.disposition === "REMOVE_AND_DISPOSE" || f.disposition === "REMOVE_AND_ASSESS") {
        items.push(bullet("Remove flooring", f.type ? titleCase(f.type) : null, flooringExtent(f) ?? "floor area"));
      } else if (f.disposition === "LIFT_AND_REINSTALL") {
        items.push(bullet("Lift carpet", null, flooringExtent(f) ?? "floor area"));
        if (f.padRemoved) items.push(bullet("Remove underpad", null, flooringExtent(f) ?? "floor area"));
      }
      /*
        A floor that stays and gets cleaned. Every branch above keys off a removal, so this is the
        only work an unfinished basement's slab has — and without it that room reached the crew with
        nothing but the equipment line, or nothing at all.

        Deliberately not gated on disposition: a floor can be cleaned whether it is being dried in
        place or has no disposition recorded, and "the PM said clean it" is the condition that
        matters. Category 1 has nothing to treat, so it is cleaned rather than cleaned and treated.
      */
      if (f.cleaningRequired) {
        /*
          An N/A category is not a category 1. It carries no statement about contamination either
          way, so the cautious reading applies — treating a floor nobody needed treated is a line an
          estimator can strike, where omitting one that was needed is a health question.
        */
        const treat = claim.waterCategory === null || isWaterNotApplicable(claim.waterCategory) || claim.waterCategory > 1 ? "Clean & treat" : "Clean";
        items.push(bullet(`${treat} ${f.type ? `${titleCase(f.type).toLowerCase()} ` : ""}floor`, null, flooringExtent(f) ?? "floor area"));
      }
    }
    /*
      Antimicrobial, per room. Same shape as equipment: a room-level fact with no action or phase
      field, so nothing derives it and it has to be rendered explicitly or it is simply lost.
    */
    /*
      Except where the room's floor is already cleaned AND treated: the treating is the antimicrobial (the owner,
      2026-11-06, of "clean & dis, concrete" scoping both lines), so a second line bills it twice. A category 1
      floor is only cleaned, so there the antimicrobial still gets its own line.
    */
    const floorTreated =
      (claim.waterCategory === null || isWaterNotApplicable(claim.waterCategory) || claim.waterCategory > 1) &&
      room.flooring.some((f) => f.phase !== "REPAIR" && f.cleaningRequired);
    if (room.antimicrobialApplied && !floorTreated) items.push(bullet("Antimicrobial application", null, null));
    /*
      Per SF of BARRIER, never the room's floor area — a barrier hangs across an opening, and its
      size has nothing to do with how big the room is. So a missing figure stays missing here.
    */
    if (room.containmentRequired) {
      items.push(bullet("Containment", "poly barrier", room.containmentSF !== null ? `${room.containmentSF} SF` : null));
    }
    // Priced per SF of floor, which the room already has — hence no quantity of its own to carry.
    if (room.hepaVacuumingRequired) items.push(bullet("HEPA vacuuming", null, "floor area"));
    // Detach now, reset on repairs — unless the PM put the appliances on the repair, when both are there.
    if (!isRepairOnly(room, "APPLIANCES")) items.push(...applianceOffLines(room));

    /*
      The subfloor comes out before the baseboard discussion, because it is under everything.
      A pair like flooring's: nothing stands on a floor with its subfloor gone, so the rebuild is
      not a separate decision the way replacing a carpet is.
    */
    for (const f of room.subfloor) {
      if (f.disposition !== "REMOVE_AND_REPLACE") continue;
      items.push(bullet(`Remove ${SUBFLOOR_LABEL[f.type ?? "OTHER"]}`, null, f.removalSF !== null ? `${f.removalSF} SF` : "floor area"));
    }

    for (const b of room.baseboard) {
      if (b.phase === "REPAIR") continue;
      if (b.action === "DETACH_AND_RESET") items.push(bullet("Detach baseboard", null, "perimeter"));
      else if (b.action === "REMOVE_AND_REPLACE") items.push(bullet("Remove baseboard", null, "perimeter"));
      /*
        The shoe gets its own line, both here and in Finish Carpentry.

        SHOE_MOLD_ONLY had a Repair install and no Emergency removal at all — a crew sheet that says
        install quarter round in a room nothing was ever taken off. And `shoeMold` on a baseboard
        coming off is the case the action enum could not express: the shoe was removed on site and
        appeared on no sheet in either phase, so nobody was asked to price it.
      */
      if (b.action === "SHOE_MOLD_ONLY") items.push(bullet("Remove shoe mold / quarter round", null, "perimeter"));
      else if (b.shoeMold === true) {
        items.push(bullet(b.action === "DETACH_AND_RESET" ? "Detach shoe mold / quarter round" : "Remove shoe mold / quarter round", null, "perimeter"));
      }
    }

    for (const w of room.walls) {
      if (!w.drywallBeingRemoved) continue;
      const height = w.cutHeight ? `cut at ${w.cutHeight === "FULL_WALL" ? "full wall" : w.cutHeight === "BASE" ? 'base height (up to 4")' : w.cutHeight === "TWO_FOOT" ? "2'" : "4'"}` : "flood cut";
      items.push(bullet("Remove drywall", height, cutRunExtent(w)));
      if (w.insulationAffected) items.push(bullet("Remove affected insulation", w.insulationType ? titleCase(w.insulationType) : null, null));
    }

    for (const c of room.ceilings) {
      items.push(bullet(c.action === "DETACH_AND_RESET" ? "Detach ceiling" : "Remove ceiling", CEILING_TYPE_LABEL[c.type] ?? titleCase(c.type), ceilingExtent(c)));
      // The scope had this line (rule 12) and the crew sheet did not — water through a ceiling soaks
      // what is above it, and that comes out with the drywall.
      if (c.aboveInsulationAffected === true) items.push(bullet("Remove wet insulation above ceiling", c.aboveInsulationType ? titleCase(c.aboveInsulationType) : null, null));
    }
    /*
      The style is named on the line, because it is what tells a crew how much door they are dealing
      with. A pocket runs inside the wall, a bifold and a bypass hang on tracks — and a scope that
      calls all three "door" prices the easiest of them.
    */
    for (const d of room.doors) items.push(bullet(d.action === "DETACH_AND_RESET" ? `Detach ${doorNoun(d)}` : `Remove ${doorNoun(d)}`, d.location, null));
    /*
      Trim is its own line, never folded into the door or window it surrounds.

      That separation is the entire reason this category exists: a warped jamb used to come out of
      the pipeline as a whole pre-hung door, which is not a missing line but an inflated one. A crew
      pulling casing off is doing minutes of work; a crew pulling a door unit is doing an hour and
      putting a new one back.
    */
    for (const t of room.trim) {
      // Trim already off — a casing taken down on the mitigation visit — has no removal half left.
      // Nothing comes off for either of these: one is already down, the other never left the wall.
      if (t.action === "RESET_ONLY" || t.action === "FINISH_ONLY") continue;
      items.push(bullet(t.action === "DETACH_AND_RESET" ? `Detach ${TRIM_KIND_LABEL[t.kind].toLowerCase()}` : `Remove ${TRIM_KIND_LABEL[t.kind].toLowerCase()}`, t.location || null, null));
    }

    // Blinds and knobs: small, separately priced, and lost entirely until they had records.
    for (const w of room.windowCoverings) {
      if (w.action === "RESET_ONLY") continue;
      items.push(bullet(w.action === "REMOVE_AND_REPLACE" ? `Remove ${WINDOW_COVERING_LABEL[w.type]}` : `Detach ${WINDOW_COVERING_LABEL[w.type]}`, w.location || null, null));
    }
    // The cabinets, their hardware, any shoring and the countertop — on the repair sheet instead when the PM put the cabinets on the repair.
    if (!isRepairOnly(room, "CABINETRY")) items.push(...cabinetryOffLines(room));

    if (room.floorRegistersDetached && room.floorRegistersDetached > 0) items.push(bullet("Detach floor registers", `${room.floorRegistersDetached}`, null));
    if (room.contents && !room.contents.manipulationDeclined) items.push(bullet("Manipulate contents", null, null));
    if (room.waterExtractionRequired) {
      const qty = room.waterExtractionSF !== null ? `${room.waterExtractionSF} SF` : fractionLabel(room.waterExtractionFraction) ?? null;
      items.push(bullet("Extract water", room.flooring.some((f) => f.type === "CARPET") ? "from carpet" : "from hard surface", qty));
    }
    /*
      One box for the job, written once on the sheet of whichever room carries the flag. It is not a
      room fact — see Room.temporaryPowerRequired — but a crew sheet is organised by room, so the
      room that mentioned it is where a crew will look for it.
    */
    if (room.temporaryPowerRequired === true) items.push(bullet("Set up temporary power distribution", null, null));

    for (const e of room.equipment) {
      items.push(bullet("Place equipment", e.type, e.quantity !== null ? `${e.quantity}` : null));
      /*
        Injecti-dry arrives with a small demolition attached: holes into the wall to get warm dry air
        behind the drywall. Its own bullet because it is its own labour, and paired with the fill on
        the repair sheet — a wall drilled on one sheet and patched on neither is the same silence the
        baseboard pair exists to prevent. The count rides along when known and is simply absent when
        not, exactly as a baseboard height does.
      */
      if (isInjectionEquipment(e.type)) {
        items.push(bullet("Drill injection holes", null, e.holeCount !== null ? `${e.holeCount}` : null));
      }
    }

    // Work no field could hold, placed in Emergency by the PM. Their words, verbatim — see UnscopedItem.
    for (const u of unscopedFor(room, "EMERGENCY")) items.push(bullet(sentenceCase(unscopedWording(u, "EMERGENCY")), null, null));

    return items;
  });

  /*
    The bin, sized from what the rooms above are putting in it. A General block like the scope's,
    and the one place on a crew sheet the estimate matters: this is the crew that orders it.
  */
  if (extraction.rooms.length > 0) {
    if (body.length > 0) body.push("");
    body.push("  General", `    - ${disposalLine(recommendDisposal(extraction, roomAreas, "EMERGENCY"))}`);
  }

  return assemble(claim, "MITIGATION_DEMO", body, [], walkway);
}

// ---- Drywall ----------------------------------------------------------------------------------

function drywallBody(extraction: WaterLossExtraction): string[] {
  return roomSections(extraction, (room) => {
    const items: string[] = [];
    /*
      The other half of "Remove affected insulation", and the half that was missing.

      The auditor's first controlled run found it: Emergency took the wet cellulose out and Repair
      boarded the wall over an empty cavity. Insulation goes in before the board, so it is a line on
      this sheet ahead of the drywall, one per wall record whose insulation came out, with the same
      run the drywall carries. This is also where the R-value finally lands.
    */
    for (const w of room.walls) {
      if (!w.drywallBeingRemoved || w.insulationAffected !== true) continue;
      items.push(bullet("Install new insulation", insulationSpec(w.insulationType, w.insulationRValue), cutRunExtent(w)));
    }
    // Fires once per distinct cut height in a room — matching the scope document, which explicitly
    // avoids repeating the line per wall record when several share a height.
    const seen = new Set<string>();
    for (const w of room.walls) {
      if (!w.drywallBeingRemoved) continue;
      const key = w.cutHeight ?? "UNKNOWN";
      if (seen.has(key)) continue;
      seen.add(key);
      const label = w.cutHeight === "FULL_WALL" ? "full wall" : w.cutHeight === "TWO_FOOT" ? "at 2'" : w.cutHeight === "FOUR_FOOT" ? "at 4'" : 'at base height (up to 4")';
      items.push(bullet("Replace drywall", label, cutRunExtent(w)));
    }
    /*
      The other half of the injection pair. On the drywall order rather than with the equipment,
      because filling and finishing a drilled hole is drywall work — the same trade that patches a
      flood cut, and not the crew that carries the drying gear back to the van.
    */
    for (const e of room.equipment) {
      if (!isInjectionEquipment(e.type)) continue;
      items.push(bullet("Fill & finish injection holes", null, e.holeCount !== null ? `${e.holeCount}` : null));
    }
    /*
      Named on the drywall order because that is the trade whose dust is being cleaned off.

      One line per size band, since that is what the tally now records and what each band prices at.
      A room with two 10–20 SF and one 41–60 SF window is three windows at two rates, and a single
      line naming one band would price all three at whichever band happened to be picked.
    */
    for (const band of WINDOW_CLEANING_SIZES) {
      const count = room.windowCleaningCounts?.[band] ?? 0;
      if (count === 0) continue;
      items.push(bullet(`Clean ${count} window${count === 1 ? "" : "s"} after drywall work`, WINDOW_CLEANING_SIZE_LABEL[band], null));
    }
    for (const c of room.ceilings) {
      if (c.type !== "DRYWALL_PLASTER" || c.action !== "REMOVE_AND_REPLACE") continue;
      // The wall pair in a different plane: what came out above the ceiling goes back before it is closed.
      if (c.aboveInsulationAffected === true) items.push(bullet("Install new insulation above ceiling", insulationSpec(c.aboveInsulationType, c.aboveInsulationRValue), ceilingExtent(c) ?? "partial"));
      if (c.finish === "TEXTURE") {
        items.push(bullet("Replace ceiling drywall ready for texture", null, ceilingExtent(c) ?? "partial"));
        items.push(
          bullet(c.textureStyle === "POPCORN" ? "Scrape & skim coat, prime and spray new texture" : "Skim coat x2, prime and apply new knockdown texture", null, null),
        );
      } else {
        items.push(bullet("Replace ceiling drywall", null, ceilingExtent(c) ?? "partial"));
      }
    }
    return items;
  });
}

function buildDrywall(claim: ClaimInfo, extraction: WaterLossExtraction, walkway: string[] = []): string {
  return assemble(claim, "DRYWALL", drywallBody(extraction), extraction.rooms, walkway);
}

// ---- Painting ---------------------------------------------------------------------------------

/** Every line here comes from lib/paintDerivation.ts — the same module the scope-document prompt draws its numbers and wording from. */
function paintingBody(extraction: WaterLossExtraction, paintableWallSF?: PaintableWallAreas): string[] {
  return roomSections(extraction, (room) => {
    const items: string[] = [];
    const seen = new Set<string>();
    room.walls.forEach((w, wallIndex) => {
      // Measured off the sketch where the PM marked the walls out; null everywhere else, and the
      // estimate below stands.
      const marked = paintableWallSF?.[`${room.roomName ?? ""}:${wallIndex}`] ?? null;
      const line = primingLine(w, marked);
      if (!line || seen.has(line)) return;
      seen.add(line);
      items.push(`    - ${line}`);
    });
    for (const b of room.baseboard) {
      /*
        The shoe is a separate length of trim and takes its own coat. Its own line for the same
        reason it has its own removal line: "baseboard and shoe both need their final coat" is two
        pieces of work, and a single baseboard line prices one of them.
      */
      if (b.shoeMold === true) {
        const shoeLine = "Finish shoe mold / quarter round";
        if (!seen.has(shoeLine)) {
          seen.add(shoeLine);
          items.push(`    - ${shoeLine}`);
        }
      }
      const line = baseboardFinishLine(b);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      items.push(`    - ${line}`);
    }
    /*
      Trim that is staying put and only needs its coat. On the PAINTING sheet because that is the
      trade doing it — it was landing on Finish Carpentry as a reset, which is re-hanging a piece
      that never came down.
    */
    for (const t of room.trim) {
      if (t.action !== "FINISH_ONLY") continue;
      const line = `Finish ${TRIM_KIND_LABEL[t.kind].toLowerCase()}${t.location ? ` – ${t.location}` : ""}`;
      if (seen.has(line)) continue;
      seen.add(line);
      items.push(`    - ${line}`);
    }

    // Ceilings were missing from this order entirely — see `ceilingPaintLine`.
    for (const c of room.ceilings) {
      const line = ceilingPaintLine(c);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      items.push(`    - ${line}`);
    }
    return items;
  });
}

function buildPainting(claim: ClaimInfo, extraction: WaterLossExtraction, paintableWallSF?: PaintableWallAreas, walkway: string[] = []): string {
  return assemble(claim, "PAINTING", paintingBody(extraction, paintableWallSF), extraction.rooms, walkway);
}

// ---- Finish Carpentry -------------------------------------------------------------------------

function finishCarpentryBody(extraction: WaterLossExtraction): string[] {
  return roomSections(extraction, (room) => {
    const items: string[] = [];
    /*
      Work the PM put wholly on the repair: it comes off on this visit, ahead of everything that goes
      back, rather than on the Mitigation & Demo sheet (owner, 2026-11-10).
    */
    if (isRepairOnly(room, "CABINETRY")) items.push(...cabinetryOffLines(room));
    if (isRepairOnly(room, "APPLIANCES")) items.push(...applianceOffLines(room));
    for (const b of room.baseboard) {
      if (b.action === "SHOE_MOLD_ONLY") {
        items.push(bullet("Install shoe mold / quarter round", null, "perimeter"));
      } else if (b.action === "DETACH_AND_RESET") {
        items.push(bullet("Reset baseboard", b.material ? BASEBOARD_MATERIAL_LABEL[b.material] ?? titleCase(b.material) : null, "perimeter"));
      } else if (b.action === "REMOVE_AND_REPLACE") {
        // Material only — height and profile are estimator spec, not something a crew installs by.
        items.push(bullet("Install new baseboard", b.material ? BASEBOARD_MATERIAL_LABEL[b.material] ?? titleCase(b.material) : null, "perimeter"));
      }
      // The other half of what Mitigation & Demo took off, on the same terms as the baseboard pair.
      if (b.action !== "SHOE_MOLD_ONLY" && b.shoeMold === true) {
        items.push(bullet(b.action === "DETACH_AND_RESET" ? "Reset shoe mold / quarter round" : "Install shoe mold / quarter round", null, "perimeter"));
      }
    }
    for (const d of room.doors) items.push(bullet(d.action === "DETACH_AND_RESET" ? `Reset ${doorNoun(d)}` : `Install new ${doorNoun(d)}`, d.location, null));
    // The other half of the pair above. A casing detached on the emergency sheet and never mentioned
    // again reads as trim nobody put back — the same failure the baseboard pair exists to prevent.
    for (const t of room.trim) {
      // A finish-only piece is painted, not carpentered — its line is on the Painting sheet below.
      if (t.action === "FINISH_ONLY") continue;
      items.push(bullet(t.action === "REMOVE_AND_REPLACE" ? `Install new ${TRIM_KIND_LABEL[t.kind].toLowerCase()}` : `Reset ${TRIM_KIND_LABEL[t.kind].toLowerCase()}`, t.location || null, null));
    }

    // The other half of both pairs above.
    for (const w of room.windowCoverings) {
      items.push(bullet(w.action === "REMOVE_AND_REPLACE" ? `Install new ${WINDOW_COVERING_LABEL[w.type]}` : `Reset ${WINDOW_COVERING_LABEL[w.type]}`, w.location || null, null));
    }
    for (const h of room.cabinetHardware) {
      items.push(bullet(h.action === "REMOVE_AND_REPLACE" ? "Install new cabinet hardware" : "Reset cabinet hardware", h.location || null, null));
    }
    // The other half of "Detach floor registers" on the Mitigation & Demo sheet.
    if (room.floorRegistersDetached && room.floorRegistersDetached > 0) items.push(bullet("Reset floor registers", `${room.floorRegistersDetached}`, null));
    // The subfloor goes back before anything stands on it. The other half of the pair above.
    for (const f of room.subfloor) {
      if (f.disposition !== "REMOVE_AND_REPLACE") continue;
      items.push(bullet(`Install new ${SUBFLOOR_LABEL[f.type ?? "OTHER"]}`, null, f.removalSF !== null ? `${f.removalSF} SF` : "floor area"));
    }
    for (const c of room.cabinetry) items.push(bullet(c.action === "DETACH_AND_RESET" ? "Reset cabinetry" : "Install new cabinetry", c.location, null));
    for (const c of room.countertops) items.push(bullet(c.action === "DETACH_AND_RESET" ? "Reset countertop" : "Install new countertop", c.material ? titleCase(c.material) : null, null));
    for (const t of room.toeKicks) items.push(bullet(t.action === "DETACH_AND_RESET" ? "Reset toe kick" : "Install new toe kick", null, null));
    /*
      The other half of the pair Mitigation & Demo detaches. A room whose emergency sheet says the
      washer came out and whose repair sheet says nothing about it reads as an appliance nobody put
      back — the same failure the baseboard pair exists to prevent, and the reason both halves are
      written from one list rather than two.
    */
    for (const a of room.appliances) items.push(bullet(`Reset ${APPLIANCE_LABEL[a.type]}`, applianceDetail(a), null));
    return items;
  });
}

function buildFinishCarpentry(claim: ClaimInfo, extraction: WaterLossExtraction, walkway: string[] = []): string {
  return assemble(claim, "FINISH_CARPENTRY", finishCarpentryBody(extraction), extraction.rooms, walkway);
}

// ---- Contents ---------------------------------------------------------------------------------

function buildContentsPackOut(claim: ClaimInfo, approach: ContentsApproach, tm: ContentsTM, bric: BricABracData, walkway: string[] = []): string {
  const body: string[] = [];

  if (approach === "TM") {
    const labor = lines(
      tm.onSiteManipulationHours && `    - Labor – on-site manipulation – ${tm.onSiteManipulationHours} hrs`,
      tm.packOutHours && `    - Labor – pack out – ${tm.packOutHours} hrs`,
    );
    if (labor.length > 0) body.push("  Labor", ...labor);

    const consumables = CONSUMABLE_ITEMS.map((item) => {
      const qty = tm.consumables[item.id];
      return qty && Number.parseFloat(qty) > 0 ? `    - ${item.label} – ${qty} ${item.unit}` : null;
    }).filter((l): l is string => l !== null);
    if (consumables.length > 0) {
      if (body.length > 0) body.push("");
      body.push("  Consumables", ...consumables);
    }

    const equipment = lines(
      tm.truckChargeCount && `    - Moving van/truck – ${tm.truckChargeCount}`,
      tm.disposalType && `    - Disposal – ${DISPOSAL_OPTIONS.find((o) => o.value === tm.disposalType)?.label ?? ""}`,
    );
    if (equipment.length > 0) {
      if (body.length > 0) body.push("");
      body.push("  Equipment", ...equipment);
    }
    if (tm.otherAdditions.trim() !== "") {
      if (body.length > 0) body.push("");
      body.push("  Other", `    - ${tm.otherAdditions.trim()}`);
    }
  } else {
    for (const room of bric.rooms) {
      const boxes = BOX_ITEMS.map((item) => {
        const qty = room.boxes[item.id];
        return qty && Number.parseFloat(qty) > 0 ? `${qty} ${item.label}` : null;
      }).filter((b): b is string => b !== null);
      const unboxable = room.unboxableItems
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "");

      const items = lines(
        room.contentSize && `    - Content size – ${CONTENT_SIZE_OPTIONS.find((o) => o.value === room.contentSize)?.label ?? ""}`,
        unboxable.length > 0 ? `    - Unboxable items (${unboxable.length}) – ${unboxable.join(", ")}` : null,
        boxes.length > 0 ? `    - Boxes – ${boxes.join(", ")}` : null,
        room.otherConsumables.trim() !== "" ? `    - Other consumables – ${room.otherConsumables.trim()}` : null,
        room.movingBlankets && Number.parseFloat(room.movingBlankets) > 0 ? `    - Moving blankets – ${room.movingBlankets}` : null,
      );
      if (items.length === 0) continue;
      if (body.length > 0) body.push("");
      body.push(`  ${room.roomName.trim() || "Room"}`, ...items);
    }

    const cleaning = buildContentCleaningSection(bric.cleaning);
    if (cleaning) {
      if (body.length > 0) body.push("");
      body.push(cleaning);
    }

    const general = lines(
      bric.nonRestorableCount && Number.parseFloat(bric.nonRestorableCount) > 0 ? `    - Non-restorable items – ${bric.nonRestorableCount}` : null,
      bric.truckChargeCount && `    - Moving van/truck – ${bric.truckChargeCount}`,
      bric.disposalType && `    - Disposal – ${DISPOSAL_OPTIONS.find((o) => o.value === bric.disposalType)?.label ?? ""}`,
    );
    if (general.length > 0) {
      if (body.length > 0) body.push("");
      body.push("  General", ...general);
    }
  }

  return assemble(claim, "CONTENTS_PACK_OUT", body, [], walkway);
}

/** Time & Material only — see availableTrades for why bric-a-brac has no pack-back order. */
function buildContentsPackBack(claim: ClaimInfo, tm: ContentsTM, walkway: string[] = []): string {
  const body = lines(tm.packBackHours && `    - Labor – pack back – ${tm.packBackHours} hrs`);
  const withHeading = body.length > 0 ? ["  Labor", ...body] : [];
  return assemble(claim, "CONTENTS_PACK_BACK", withHeading, [], walkway);
}

// ---- entry point ------------------------------------------------------------------------------

/**
 * Paintable wall area measured off the sketch, keyed by "<room name>:<wall index>".
 *
 * Supplied by the caller rather than computed here: the sketch and its markings live in the page's
 * state, and work-order building has always been a pure function of data it is handed. Absent for
 * every wall the PM did not mark, which is the normal case.
 */
export type PaintableWallAreas = Record<string, number | null>;

export interface WorkOrder {
  trade: Trade;
  label: string;
  text: string;
}

/** Builds every selected work order. Pure — no API calls, no state mutation. */
export function buildWorkOrders(params: {
  trades: Trade[];
  claim: ClaimInfo;
  extraction: WaterLossExtraction | null;
  contentsApproach: ContentsApproach;
  contentsTM: ContentsTM;
  bricABrac: BricABracData;
  dgigData: DGIGData | null;
  /** Wall areas marked out on the sketch — see `PaintableWallAreas`. */
  paintableWallSF?: PaintableWallAreas;
  /** Each room's floor area and wall run from the sketch, for the disposal estimate — see lib/debris.ts. */
  roomAreas?: RoomAreasByName;
  /** The exterior's lines in scope, measured off the sketch — see `exteriorScopeLines`. */
  exterior?: ExteriorScopeLines;
}): WorkOrder[] {
  const { trades, claim, extraction, contentsApproach, contentsTM, bricABrac, dgigData, paintableWallSF, roomAreas, exterior } = params;
  // A contents-only claim has no extraction at all — the contents builders don't need one.
  const empty: WaterLossExtraction = extraction ?? { loss: emptyLoss(), rooms: [] };
  // On every sheet when the PM said the way in needs protecting — see WALKWAY_LINE.
  const walkway = claimTravelPathLine(claim, empty.loss) ? [WALKWAY_LINE] : [];

  return trades.map((trade) => {
    let text: string;
    switch (trade) {
      case "MITIGATION_DEMO":
        text = buildMitigationDemo(claim, empty, dgigData, roomAreas ?? {}, walkway);
        break;
      case "DRYWALL":
        text = buildDrywall(claim, empty, walkway);
        break;
      case "PAINTING":
        text = buildPainting(claim, empty, paintableWallSF, walkway);
        break;
      case "FINISH_CARPENTRY":
        text = buildFinishCarpentry(claim, empty, walkway);
        break;
      // No walkway line: these crews work outside (owner, 2026-12-01: "take it off roofing and siding").
      case "ROOFING":
        text = assemble(claim, trade, exteriorSection(exterior?.roofing ?? []));
        break;
      case "SIDING":
        text = assemble(claim, trade, exteriorSection(exterior?.siding ?? []));
        break;
      case "CONTENTS_PACK_OUT":
        text = buildContentsPackOut(claim, contentsApproach, contentsTM, bricABrac, walkway);
        break;
      case "CONTENTS_PACK_BACK":
        text = buildContentsPackBack(claim, contentsTM, walkway);
        break;
    }
    return { trade, label: TRADE_LABEL[trade], text };
  });
}
