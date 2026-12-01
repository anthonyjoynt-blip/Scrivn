/**
 * No gap-check question may ask what extraction could already have captured.
 *
 * The bug this exists to prevent, reported three separate times before anyone saw the pattern:
 *
 *   - "Is the hardwood floating or glued down?" — asked after the PM said "glued".
 *   - "Is insulation affected?" — asked after the PM said it was.
 *   - "Are there light fixtures?" — asked after a fixture was described, and while that same
 *     fixture appeared in the generated scope document.
 *
 * One cause. Gap-check reads ONLY the extraction tree; document generation is also given the
 * transcript. So a fact with no home in the tree is invisible to gap-check and visible to
 * generation — which is why the PM gets asked about something the finished document already
 * states. Every field below is therefore a decision: either extraction captures it, or a human
 * decided it is not worth a schema slot and being asked is correct.
 *
 * This file is that decision written down. Adding a question without listing its field here fails
 * the run, which is the point — the next instance should be a failing test, not a bug report.
 */

/**
 * Fields extraction can populate today. Call 1 is `extractionSchema`, call 2 is
 * `extractionDetailSchema` — see `lib/schema.ts`. A question gated on one of these is correct: the
 * gate only fires when extraction genuinely came back empty.
 */
export const EXTRACTABLE = new Set([
  // ── Call 1: structure ────────────────────────────────────────────────────────────────────────
  "loss:category", "loss:lossClass", "loss:source", "loss:dateOfLoss", "loss:yearOfBuilding",
  "loss:asbestosSamplesTaken", "loss:asbestosSampleCount", "loss:isBasementLoss",
  "loss:hvacInspectionRequired",
  "room:roomName", "room:floorRegistersDetached", "room:contents",
  "flooring:type", "flooring:vinylSubtype", "flooring:disposition", "flooring:phase",
  "flooring:phaseUncertain", "flooring:padPresent", "flooring:padRemoved",
  "baseboard:heightIn", "baseboard:action", "baseboard:phase", "baseboard:phaseUncertain",
  "wall:wallMaterial", "wall:drywallBeingRemoved", "wall:insulationAffected",
  "door:location", "door:action",
  "cabinetry:location", "cabinetry:action",
  "countertop:action", "countertop:material",
  "ceiling:type", "ceiling:action", "ceiling:finish", "ceiling:replaceSF",
  "plumbing:fixtureType", "plumbing:action", "plumbing:topDetached", "plumbing:topKept",
  "plumbing:topMaterial",
  "equipment:type", "equipment:quantity",

  // ── Call 2: spec detail ──────────────────────────────────────────────────────────────────────
  "flooring:carpetStyle",
  "flooring:hardwoodConstruction", "flooring:hardwoodInstallation", "flooring:vinylInstallation",
  // How much floor is coming out, any type. Stated dimensions ("six by eight feet") are multiplied
  // out during the detail pass; the question below only fires when nothing was stated at all.
  "flooring:removalSF",
  // The qualitative half, since 2026-09-13 — "the whole room" is stated far more often than a figure,
  // and asking for it after the PM said it was the auditor's first ASKED_ANYWAY finding.
  "flooring:removalFraction",
  // Water extraction, same date, same finding: "we extracted standing water off the whole floor" was
  // followed by two questions. The `required` flag still stands as a backstop question when unstated.
  "waterExtraction:required", "waterExtraction:sf", "waterExtraction:fraction",
  // doorStyle is a SEPARATE axis from doorType — a pocket door has a core too. saveHardware moved
  // here from the deliberately-asked list below: a PM saying "save them if possible" is an
  // observation, and asking anyway got it wrong on one of two doors in a real transcript.
  "door:doorType", "door:doorStyle", "door:unitType", "door:saveHardware",
  // Shoring is spec about a cabinet removal, and a PM states it in the same breath as the removal.
  "cabinetry:extent", "cabinetry:shoringRequired",
  // The layer under the floor — its own record, not a flooring field. See SubfloorRecord.
  "subfloor:type", "subfloor:disposition", "subfloor:removalSF",
  "ceilingLightFixtures:present", "ceilingLightFixtures:count",
  "baseboard:material", "baseboard:mdfProfile",
  "wall:cutHeight", "wall:insulationType",
  "ceiling:textureStyle", "ceiling:aboveInsulationAffected", "ceiling:aboveInsulationType",
]);

/**
 * Fields no extraction pass captures, each with the reason it is a question rather than a schema
 * slot. Every entry is a claim that a PM does NOT reliably state this on a walkthrough — if one
 * turns out to be stated routinely, the fix is to move it into the detail pass, not to widen this
 * list.
 *
 * The two schema ceilings behind these are real and documented: call 1 cannot take another field of
 * any size (`lib/schema.ts`), and whole categories were cut to get under the second one.
 */
export const DELIBERATELY_ASKED = new Map([
  // Quantities. A PM says "flood cut two feet up", rarely "thirty-one linear feet" — and where they
  // do, `parseAreaQuantity` takes it in the answer. The moisture map also pre-fills these.
  // The one question asked on principle rather than for want of data: extraction could guess a
  // phase from the words, but an item it had no field for is exactly the item a person must see
  // before it reaches a document. The answer is the confirmation. See UnscopedItem.
  ["unscoped:disposition", "always asked — the PM places or drops work extraction had no field for"],
  // A PM says the cabinets are coming out, rarely what happens to the top on them.
  ["countertop:withCabinets", "asked when cabinets under a top come out and no countertop was said"],
  // A PM says "the stove", rarely what it burns.
  ["appliance:fuel", "asked of every range — gas or electric is priced apart"],
  // "All appliances" names none; the pick list is how they are named.
  ["appliances:which", "asked when appliances were spoken of without naming which"],
  // Asked of a both-phases item: the words of its Repair line, which are the PM's to give, not a model's.
  ["unscoped:repairDescription", "typed by the PM when an item goes in both phases — what goes back in"],
  ["wall:cutRunFt", "a measured quantity, pre-filled from the moisture map where one exists"],
  ["wall:cutRunFraction", "the qualitative half of cutRunFt"],
  ["flooring:carpetLiftSF", "a measured quantity, pre-filled from the moisture map"],
  ["flooring:carpetLiftFraction", "the qualitative half of carpetLiftSF"],
  ["flooring:padRemovedSF", "a measured quantity, pre-filled from the moisture map"],
  ["flooring:padRemovedFraction", "the qualitative half of padRemovedSF"],
  ["ceiling:replaceFraction", "the qualitative half of replaceSF, which IS extracted"],

  // R-values. Read off a label or a depth gauge on site, not something dictated on a walkthrough.
  ["wall:insulationRValue", "read off the batt label or a depth gauge, not dictated"],
  ["ceiling:aboveInsulationRValue", "read off the batt label or a depth gauge, not dictated"],

  // Decisions the PM makes later, not observations they make on site.
  ["ceilingFixtures:inRemovalArea", "a judgement about the removal boundary, not stated"],
  ["room:otherCeilingFixtures", "free text, deliberately open-ended"],
  ["plumbing:sinkAlsoNeeded", "a rebuild decision"],
  ["plumbing:sinkFaucetSaved", "a rebuild decision"],
  ["plumbing:grade", "a replacement-spec decision made when pricing"],

  // Post-construction cleanup — describes the mess the repair makes, which nobody narrates while
  // describing damage. See `Room.windowCleaningAsked`.
  ["windowCleaning:present", "post-construction cleanup, never narrated as damage"],
  ["windowCleaning:counts", "post-construction cleanup, never narrated as damage"],

  // Gap-check bookkeeping — flags that exist to make the question fire exactly once.
  ["room:baseboardConfirmedAbsent", "bookkeeping, not a fact about the building"],
  ["room:equipmentAsked", "bookkeeping, not a fact about the building"],

  // Categories cut wholesale to get under the compiled-grammar ceiling. Each is a question today
  // because its whole record type is absent from extraction, not because the field is unknowable.
  ["outlet:detachScope", "outlets cut from extraction entirely (schema.ts round 1)"],
  ["outlet:voltage", "outlets cut from extraction entirely (schema.ts round 1)"],
  ["panel:requiresInspection", "electrical panel cut from extraction entirely (round 1)"],
  ["panel:amperage", "electrical panel cut from extraction entirely (round 1)"],
  ["panel:includeMeterWork", "electrical panel cut from extraction entirely (round 1)"],
  ["wallTile:surface", "wall tile cut from extraction entirely (round 2)"],
  ["wallTile:trimPresent", "wall tile cut from extraction entirely (round 2)"],
  ["wallTile:trimLinearFt", "wall tile cut from extraction entirely (round 2)"],
  ["toeKick:method", "toe kicks cut from extraction entirely (round 2)"],
  ["stairs:riserStyle", "stairs cut from extraction entirely (round 2)"],
  ["stairs:skirtingCarpeted", "stairs cut from extraction entirely (round 2)"],
  ["stairs:risersFlooredAsWell", "stairs cut from extraction entirely (round 2)"],
  ["stairs:nosingMaterial", "stairs cut from extraction entirely (round 2)"],
  ["stairs:nosingPresent", "stairs cut from extraction entirely (round 2)"],
  ["ceiling:detachScope", "suspended-tile detail; the type itself is extracted, this is not"],
  ["ceiling:tileSize", "suspended-tile detail, rarely stated"],
  ["ceiling:mountMethod", "suspended-tile detail, rarely stated"],
  ["plumbing:basinCount", "vanity detail beyond what the cut schema carries"],
  ["plumbing:mount", "vanity detail beyond what the cut schema carries"],
  ["plumbing:includesSurround", "tub/shower detail beyond what the cut schema carries"],
  ["plumbing:surroundMaterial", "tub/shower detail beyond what the cut schema carries"],

  // Bookkeeping flags that exist so a question fires exactly once, whichever way it is answered.
  // They are not facts about the building, so there is nothing for extraction to capture.
  ["equipment:used", "bookkeeping — makes the drying-equipment backstop fire once"],
  /*
    How many holes an injecti-dry install puts in the wall. Call 1 carries a type and a quantity for
    an equipment record and has no grammar left for a third field (see schema.ts), and a PM names the
    equipment far more often than they count the holes while dictating. So it is asked — and both
    lines it feeds, the drilling and the filling, render with or without it.
  */
  ["equipment:holeCount", "a count nobody narrates; the equipment is stated, the holes are asked"],

  /*
    Light fixture TYPE is the one part of the trio still asked. Presence and count are extracted
    now, but a PM saying "a light fixture" almost never says whether it is recessed, a chandelier or
    a plain fixture — and that distinction changes the line item, so a guess would be worse than the
    question. If transcripts turn out to state it, move it into the detail pass alongside the others.
  */
  ["ceilingLightFixtures:type", "the kind of fixture is rarely named, and it changes the line item"],

  /*
    The consolidated equipment question. Its FIELD — equipment quantity — is extractable and listed
    above; this asks it once for every room at a time because the transcript stated a total for the
    job and never split it. So it fires precisely when extraction came back with equipment and no
    quantity, which is the honest gap, not a fact anybody skipped capturing.
  */
  ["equipment:allRooms", "one tally the PM stated for the job, distributed across rooms"],

  // Claim-level, collected at intake rather than dictated.
  ["claim:categoryEscalation", "a PM judgement prompted by elapsed time, never in the transcript"],
  /*
    How contents work is being scoped — a separate assignment, or line items inside Emergency and
    Repair. Extraction can see that contents ARE affected (it records that per room) but not how the
    company intends to bill them, which is a commercial decision made after the walkthrough.
  */
  ["claim:contentsAssignment", "how the contents work is scoped, decided after the walkthrough rather than during it"],
  // Whether to scope the contents in this sitting or come back to it. A scheduling choice about the
  // PM's own afternoon; there is nothing in a transcript that could answer it.
  ["claim:contentsScopeTiming", "when the PM intends to do the work, not a fact about the loss"],
  /*
    Floor protection along the way in to the work (owner, 2026-12-01). A walkthrough describes the
    damage, not the route the crew carries it out by, so this is asked of every water claim with
    Emergency or Repair work. Calls 1 and 2 are full; if PMs turn out to dictate it, it belongs in
    call 4 (extractionSupplement.ts), not here.
  */
  ["loss:travelPathProtection", "how the crew gets to the work, not a description of the damage — asked of every water claim"],
  ["loss:travelPathLF", "a length the PM paces or estimates for the route in, asked once protection is needed"],
  ["contents:size", "an operational estimate, not a description of damage"],
]);

/**
 * Turns a question id into the `record:field` key the two tables above are written in.
 *
 * Ids are structured (`room:0:wall:1:cutHeight`), so the record type and field fall out of the
 * shape. Indices are stripped: which wall it is says nothing about whether the FIELD is extractable.
 */
export function fieldKeyFor(questionId) {
  const parts = questionId.split(":").filter((p) => !/^\d+$/.test(p));
  if (parts[0] === "room" && parts.length >= 3) return `${parts[1]}:${parts.slice(2).join(":")}`;
  if (parts[0] === "room" && parts.length === 2) return `room:${parts[1]}`;
  if (parts[0] === "claim") return `claim:${parts[1]}`;
  if (parts[0] === "asbestos") return `loss:asbestos${parts[1] === "taken" ? "SamplesTaken" : "SampleCount"}`;
  if (parts[0] === "loss") return `loss:${parts[1]}`;
  // The equipment type is free text (and contains spaces), so the decision is recorded against the
  // question rather than against every type a transcript might name.
  if (parts[0] === "equipment" && parts[1] === "allRooms") return "equipment:allRooms";
  return parts.join(":");
}
