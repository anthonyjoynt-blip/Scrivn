/**
 * Gap-check must terminate.
 *
 *   npm run test:gapcheck
 *
 * The whole engine is a loop: ask questions, apply the answers, ask again, stop when there is
 * nothing left. Nothing in it guarantees that stopping ever happens — a question whose trigger
 * survives its own answer comes back every round, and the PM is left pressing Continue on a form
 * that will not advance.
 *
 * That is not a hypothetical: it was reported from the field. So this drives the real engine the
 * way the real UI does — answer every question in the round, apply them in order, regenerate — and
 * fails with the ids of whatever will not die.
 */

import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { declaredState, savedKeys, notPersisted, appliedSetters } from "./persistRule.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXTRACTABLE, DELIBERATELY_ASKED, fieldKeyFor } from "./extractable.mjs";
import { checkResetClearsEveryState } from "./resetRule.mjs";
import { checkCarryOver } from "./carryOver.mjs";
import { checkSameRound, checkNoEffectRewritesRound } from "./sameRound.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const outDir = mkdtempSync(join(tmpdir(), "gapcheck-tests-"));
const bundlePath = join(outDir, "bundle.mjs");

await build({
  entryPoints: [join(here, "entry.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundlePath,
  alias: { "@": root },
  logLevel: "error",
});

const mod = await import(pathToFileURL(bundlePath).href);
const {
  evaluate,
  applyAnswer,
  withDerivedFields,
  emptyClaimInfo,
  claimInfoQuestions,
  isClaimInfoQuestion,
  applyClaimAnswer,
  isContentsSizeQuestion,
  isRepairOnlyQuestion,
  isEmergencyOnlyQuestion,
  isEquipmentPresenceQuestion,
  isWaterExtractionQuestion,
  resolveRound,
  totalWindowsToClean,
  canApplyToAllRooms,
  siblingQuestionIds,
  isQuestionAnswered,
  equipmentNeedsConsolidating,
  consolidatedEquipmentId,
  recordRound,
  formatQuestionLog,
  hasQuestionLog,
  canonicalRecordShapes,
  claimStatus,
  resumeStep,
  contentsOutstanding,
  emptySavedClaimState,
  CLAIM_STATUS_ORDER,
  isClaimIdentityComplete,
  WATER_NOT_APPLICABLE,
  waterScaleLabel,
  buildScopeDocumentHeaderLines,
  contentsScopingNeeded,
  sketchMeasureFor,
} = mod;

let passed = 0;
const failures = [];
function check(ok, message) {
  if (ok) passed += 1;
  else failures.push(message);
}

/*
  The page's own function, imported rather than re-implemented.

  This used to be a hand copy of the claim page's claim-context filtering, which is a copy that
  drifts: the suite could pass against filtering the product no longer did. `nextQuestions` and
  `resolveRound` now live in `lib/questionRound.ts` precisely so both callers are the same code.
*/
const nextQuestions = mod.nextQuestions;

/**
 * What a PM would type. `choose` lets a test steer particular questions — answering the ceiling
 * finish "Smooth" is the whole point of the reported case.
 */
function answerFor(q, choose) {
  const steered = choose(q);
  if (steered !== undefined) return steered;
  if (q.defaultValue !== undefined) return q.defaultValue;
  switch (q.kind.type) {
    case "choice":
      return q.kind.options[0];
    case "yesNo":
      return "Yes";
    case "wholeNumber":
      return "2";
    case "decimal":
      return "2.5";
    case "multiChoice":
      // The first real option: a pick, so the records it makes are exercised too.
      return q.kind.options[0] ?? q.kind.none;
    case "bucketCounts":
      // One of each bucket — exercises the multi-band path rather than collapsing to a single value.
      return q.kind.buckets.map((b) => `${b.key}:1`).join(",");
    case "text":
      /*
        Every free-text question in the engine is an area quantity, and an area quantity is parsed —
        an unparseable answer is discarded and the question comes straight back. "n/a" here made the
        whole suite look like it had found a hang in the ceiling and extraction quantities, when all
        it had found was the harness typing nonsense into a field that asks for a number.
      */
      return "100 SF";
    default:
      return "n/a";
  }
}

/**
 * Runs the loop the way the page does. Returns how it ended.
 *
 * Every question in a round gets answered, because every question in a round is answerable — that is
 * the invariant `findPrematureQuestions` below enforces. This loop checks the other half: that
 * answering them all actually gets you out.
 */
function runToCompletion(claim, extraction, choose = () => undefined, maxRounds = 40) {
  let c = claim;
  let e = withDerivedFields(extraction);
  const seen = [];
  for (let round = 0; round < maxRounds; round += 1) {
    const questions = nextQuestions(c, e);
    // The finished tree comes back too: "did it terminate" is half the question, and "what did it
    // end up recording" is the other half — a field nobody was asked about is invisible to the first.
    if (questions.length === 0) return { ok: true, rounds: round, seen, claim: c, extraction: e };
    seen.push(questions.map((q) => q.id));

    for (const q of questions) {
      const answer = answerFor(q, choose);
      if (isClaimInfoQuestion(q.id)) {
        const result = applyClaimAnswer(c, e, q.id, answer);
        c = result.claim;
        e = result.extraction;
      } else {
        e = applyAnswer(e, q.id, answer);
      }
    }
    e = withDerivedFields(e);
  }
  // Whatever is in every one of the last few rounds is what will not die.
  const tail = seen.slice(-3);
  const stuck = tail.length === 0 ? [] : tail[0].filter((id) => tail.every((r) => r.includes(id)));
  return { ok: false, rounds: maxRounds, stuck, seen, claim: c, extraction: e };
}

/**
 * No question may be asked before it is known whether it applies.
 *
 * This is the reported bug, stated as a property. "Popcorn or knockdown?" appeared in the same round
 * as "Texture or smooth?", so answering Smooth left a question on screen with neither option true
 * and no way to dismiss it. The termination loop above cannot see this — it answers everything, so
 * it always gets out.
 *
 * The probe is mechanical: answer ONE question, regenerate, and see what else vanished. Anything
 * that disappears without having been answered was never really being asked — it was waiting on the
 * answer just given, and it should not have been on the pending list until that answer existed.
 *
 * There is deliberately no exemption. An earlier version let a question opt out by declaring what it
 * depended on, and the UI hid it — but `isComplete` is `questions.length === 0`, computed from the
 * engine's list and not the screen's, so a hidden question still held the flow open. The only fix
 * that reaches every consumer is not generating it, so that is the only thing this accepts.
 */
function answerSpace(q) {
  if (q.kind.type === "choice") return q.kind.options;
  if (q.kind.type === "yesNo") return ["Yes", "No"];
  return [];
}

function findPrematureQuestions(claim, extraction, maxRounds = 40) {
  let c = claim;
  let e = withDerivedFields(extraction);
  const found = [];
  for (let round = 0; round < maxRounds; round += 1) {
    const questions = nextQuestions(c, e);
    if (questions.length === 0) break;

    for (const parent of questions) {
      for (const option of answerSpace(parent)) {
        let probeClaim = c;
        let probe = e;
        if (isClaimInfoQuestion(parent.id)) {
          const r = applyClaimAnswer(probeClaim, probe, parent.id, option);
          probeClaim = r.claim;
          probe = r.extraction;
        } else {
          probe = applyAnswer(probe, parent.id, option);
        }
        const after = new Set(nextQuestions(probeClaim, withDerivedFields(probe)).map((q) => q.id));
        for (const dependent of questions) {
          if (dependent.id === parent.id || after.has(dependent.id)) continue;
          found.push(`${dependent.id} vanishes when ${parent.id} is answered "${option}"`);
        }
      }
    }

    for (const q of questions) {
      const answer = answerFor(q, () => undefined);
      if (isClaimInfoQuestion(q.id)) {
        const r = applyClaimAnswer(c, e, q.id, answer);
        c = r.claim;
        e = r.extraction;
      } else {
        e = applyAnswer(e, q.id, answer);
      }
    }
    e = withDerivedFields(e);
  }
  return [...new Set(found)];
}

/* ── Fixtures ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Every field of `Room`, defaulted the way a freshly-extracted room arrives: nothing answered.
 *
 * All of them, deliberately. A missing field reads as `undefined`, which is not `null` — the gates
 * here are written against `null`, so an omitted field either skips a question silently or throws
 * inside a generator that assumed a string. Both hide whatever the test was meant to find.
 */
function room(name, overrides = {}) {
  return {
    roomName: name,
    flooring: [],
    baseboard: [],
    walls: [],
    doors: [],
    cabinetry: [],
    toeKicks: [],
    countertops: [],
    wallTile: [],
    ceilings: [],
    outlets: [],
    lightFixtures: [],
    electricalPanel: null,
    plumbingFixtures: [],
    stairs: null,
    floorRegistersDetached: null,
    contents: null,
    equipment: [],
    waterExtractionRequired: null, antimicrobialApplied: null, containmentRequired: null, containmentSF: null, hepaVacuumingRequired: null, temporaryPowerRequired: null, appliances: [], trim: [], windowCoverings: [], cabinetHardware: [], subfloor: [], unscoped: [],
    waterExtractionSF: null,
    waterExtractionFraction: null,
    baseboardConfirmedAbsent: false,
    windowCleaningAsked: false,
    windowCleaningCounts: null,
    equipmentAsked: false,
    ceilingLightFixturesPresent: null,
    ceilingFixturesInRemovalArea: null,
    ceilingLightFixtureType: null,
    ceilingLightFixtureCount: null,
    otherCeilingFixtures: null,
    ...overrides,
  };
}

function extractionWith(rooms, loss = {}) {
  return {
    loss: {
      category: 1,
      lossClass: 2,
      source: "Supply line",
      dateOfLoss: "2026-08-30",
      yearOfBuilding: 1998,
      asbestosTestingRequired: false,
      asbestosSamplesTaken: null,
      asbestosSampleCount: null,
      travelPathProtection: null,
      travelPathLF: null,
      ...loss,
    },
    rooms,
  };
}

const claim = {
  ...emptyClaimInfo(),
  customerName: "Test",
  jobNumber: "J-1",
  insurer: "Other",
  lossType: "WATER",
  waterCategory: 1,
  waterClass: 2,
  scopePhases: ["EMERGENCY", "REPAIR"],
  address: "1 Test St",
  pmName: "PM",
  dateOfLoss: "2026-08-30",
};

/* ── The reported case: a ceiling answered SMOOTH ──────────────────────────────────────────────── */

/*
  One room carrying a record of every kind, each with its optional fields null and an action that
  triggers the follow-ups. This is the shape that finds a question with no working handler: a
  question whose answer does not change the extraction regenerates identically for ever, and the
  loop below is the only thing that notices.
*/
function everyRecordRoom(name) {
  return room(name, {
    flooring: [
      {
        type: "CARPET", carpetStyle: null, padPresent: null, vinylSubtype: null, vinylInstallation: null,
        vinylSubstrate: null, hardwoodConstruction: null, hardwoodConstructionOther: null, hardwoodInstallation: null,
        disposition: "REMOVE_AND_DISPOSE", phase: null, phaseUncertain: true, padRemoved: null,
        removalSF: null, removalFraction: null, cleaningRequired: null, cleaningRequired: null,
        carpetLiftSF: null, carpetLiftFraction: null, padRemovedSF: null, padRemovedFraction: null,
      },
    ],
    baseboard: [
      { material: null, heightIn: null, wallRunFt: null, action: null, disposition: "REMOVE_AND_DISPOSE", shoeMold: null, phase: null, phaseUncertain: true, mdfProfile: null },
    ],
    walls: [
      { wallMaterial: "DRYWALL", drywallBeingRemoved: true, insulationAffected: null, insulationType: null, insulationRValue: null, floodCutHeightIn: null, cutHeight: null, cutRunFt: null, cutRunFraction: null },
    ],
    doors: [{ location: "Entry", action: "REMOVE_AND_REPLACE", slabOnly: null, doorType: null, doorStyle: null, unitType: null, saveHardware: null }],
    cabinetry: [{ location: "Base run", action: "REMOVE_AND_REPLACE", extent: null, grade: null, shoringRequired: null }],
    toeKicks: [{ action: "REMOVE_AND_REPLACE", method: null }],
    countertops: [{ action: "REMOVE_AND_REPLACE", material: null }],
    wallTile: [{ surface: null, trimPresent: null, trimLinearFt: null }],
    ceilings: [
      {
        type: "DRYWALL_PLASTER", action: "REMOVE_AND_REPLACE", finish: null, textureStyle: null, spaceAboveHasInsulation: true,
        aboveInsulationAffected: null, aboveInsulationType: null, aboveInsulationRValue: null, detachScope: null, tileSize: null,
        mountMethod: null, replaceSF: null, replaceFraction: null,
      },
    ],
    outlets: [{ action: "DETACH_AND_RESET", isOutlet: true, detachScope: null, voltage: null }],
    lightFixtures: [{ action: "DETACH_AND_RESET", fixtureType: null }],
    plumbingFixtures: [
      {
        fixtureType: "SINK", action: "DETACH_AND_RESET", basinCount: null, mount: null, sinkAlsoNeeded: null,
        topDetached: null, topKept: null, topMaterial: null, sinkFaucetSaved: null, grade: null,
        includesSurround: null, surroundMaterial: null,
      },
    ],
    stairs: { flooringType: "CARPET", riserStyle: null, skirtingCarpeted: null, risersFlooredAsWell: null, nosingMaterial: null, nosingPresent: null },
    electricalPanel: { requiresInspection: null, includedInScope: true, amperage: null, includeMeterWork: null },
    /*
      Injecti-dry alongside the air movers, so the hole-count question FIRES in the fixture the
      extractable audit walks. It is conditional on the equipment type, and a conditional question on
      a type nothing fixtures is one the audit cannot see — which is exactly how a new field slips
      past the check meant to catch it.
    */
    equipment: [{ type: "air movers", quantity: null, holeCount: null }, { type: "injecti-dry units", quantity: 1, holeCount: null }],
    /*
      A subfloor record for the same reason the injecti-dry one is here: its questions are
      conditional on a record existing, and a conditional question on a record nothing fixtures is
      invisible to the extractable audit — which is precisely the check meant to catch a new field.
      That happened once already, with the injection hole count.
    */
    subfloor: [{ type: null, disposition: null, removalSF: null }],
    // And an unscoped item, for the same reason again: its question is conditional on a record.
    unscoped: [{ description: "replace two outlets on the wet wall", disposition: null }],
    contents: null,
  });
}

/* ── The reported case: a ceiling answered SMOOTH ──────────────────────────────────────────────── */

const oneRoom = extractionWith([everyRecordRoom("Bedroom")]);

/*
  The fixture is checked before anything is concluded from it.

  Every `action` above started out as "REPLACE", which is not a value the enum has — so the ceiling,
  door, cabinetry and countertop branches never fired and the whole suite passed while testing
  nothing. A fixture full of plausible-looking strings fails silently; this is what makes it speak up.
*/
const firstRound = nextQuestions(claim, withDerivedFields(oneRoom)).map((q) => q.id);
for (const required of [
  "room:0:ceiling:0:finish",
  "room:0:cabinetry:0:extent",
  "room:0:door:0:doorType",
  "room:0:wall:0:insulationAffected",
  "room:0:windowCleaning:present",
]) {
  check(firstRound.includes(required), `fixture actually asks ${required} (it asked: ${firstRound.join(", ")})`);
}

/*
  The reported bug, named directly.

  It is not enough that the flow completes, and it is not enough that the UI hides the question: the
  requirement is that "popcorn or knockdown" is never QUEUED for a ceiling that isn't textured. So
  these assert on the engine's pending list — the same list `isComplete` counts — rather than on
  anything a screen decided to show.
*/
const TEXTURE_STYLE = "room:0:ceiling:0:textureStyle";

check(
  !firstRound.includes(TEXTURE_STYLE),
  `textureStyle is not queued while the finish is still unanswered (round 1 asked: ${firstRound.join(", ")})`,
);

/** Every question id this run ever put on the pending list, across every round. */
function idsEverAsked(choose) {
  const result = runToCompletion(claim, oneRoom, choose);
  return { ok: result.ok, ids: new Set((result.seen ?? []).flat()), stuck: result.stuck ?? [] };
}

const smooth = idsEverAsked((q) => (q.id.endsWith(":finish") ? "Smooth" : undefined));
check(smooth.ok, `a ceiling answered Smooth completes (stuck on: ${smooth.stuck.join(", ") || "n/a"})`);
check(!smooth.ids.has(TEXTURE_STYLE), "a ceiling answered Smooth never queues textureStyle, in any round");

// The other half: gating it must not make it unreachable. A textured ceiling still gets asked.
const textured = idsEverAsked((q) => (q.id.endsWith(":finish") ? "Texture" : undefined));
check(textured.ok, `and so does one answered Texture (stuck on: ${textured.stuck.join(", ") || "n/a"})`);
check(textured.ids.has(TEXTURE_STYLE), "a ceiling answered Texture does still get asked which texture");

/* ── Every question, answered every way ────────────────────────────────────────────────────────── */

const twoRooms = extractionWith([everyRecordRoom("Kitchen"), everyRecordRoom("Bathroom")]);

const allFirst = runToCompletion(claim, twoRooms);
check(allFirst.ok, `two fully-populated rooms complete on first-option answers (stuck on: ${(allFirst.stuck ?? []).join(", ") || "n/a"})`);

const allLast = runToCompletion(claim, twoRooms, (q) => (q.kind.type === "choice" ? q.kind.options[q.kind.options.length - 1] : undefined));
check(allLast.ok, `and on last-option answers (stuck on: ${(allLast.stuck ?? []).join(", ") || "n/a"})`);

// "No" everywhere is where a dependent gets orphaned: its gate closes and its own answer is discarded.
const allNo = runToCompletion(claim, twoRooms, (q) => {
  if (q.kind.type === "yesNo") return "No";
  if (q.id.endsWith(":finish")) return "Smooth";
  return undefined;
});
check(allNo.ok, `answering No to every yes/no completes (stuck on: ${(allNo.stuck ?? []).join(", ") || "n/a"})`);

const allYes = runToCompletion(claim, twoRooms, (q) => (q.kind.type === "yesNo" ? "Yes" : undefined));
check(allYes.ok, `and Yes to every yes/no (stuck on: ${(allYes.stuck ?? []).join(", ") || "n/a"})`);

// Zero is a real answer, and the classic way a count question fails to record itself.
const zeros = runToCompletion(claim, twoRooms, (q) => (q.kind.type === "wholeNumber" ? "0" : undefined));
check(zeros.ok, `answering 0 to every count completes (stuck on: ${(zeros.stuck ?? []).join(", ") || "n/a"})`);

/* ── The reported case: a baseboard removed and never replaced ─────────────────────────────────── */

/*
  Reported from the field. One claim's Emergency section carried "Remove baseboard – MDF baseboard,
  profiled – perimeter" for a bathroom and its Repair section said nothing about that baseboard at
  all, while the bedroom and closet in the same claim — same material, same work — each got their
  "Replace baseboard" line. The one difference between the rooms was a single field: extraction had
  captured an action for the bedroom's record and not for the bathroom's.

  Nothing ever asked for it. Every question on a baseboard record is gated on its action, so a record
  that arrived without one was asked its material and nothing else, and gap-check reported complete
  with the action still null — and the replacement half of the job is keyed off exactly that field in
  both outputs, the scope document (documentGenerationPrompt.ts) and the Finish Carpentry work order
  (workOrders.ts). The missing height was the visible symptom; the unasked action is the bug.
*/

/**
 * The shape extraction actually produces (see extractionWire.ts's baseboardToDomain): material,
 * disposition and mdfProfile are always null out of extraction, and action only when the PM said so.
 */
function extractedBaseboard(overrides = {}) {
  return { material: null, heightIn: null, wallRunFt: null, action: null, disposition: null, shoeMold: null, phase: null, phaseUncertain: false, mdfProfile: null, ...overrides };
}
function removalFlooring() {
  return {
    type: "VINYL", carpetStyle: null, padPresent: null, vinylSubtype: "SHEET", vinylInstallation: null,
    vinylSubstrate: null, hardwoodConstruction: null, hardwoodConstructionOther: null, hardwoodInstallation: null,
    disposition: "REMOVE_AND_DISPOSE", phase: null, phaseUncertain: false, padRemoved: null,
    removalSF: null, removalFraction: null, cleaningRequired: null,
    carpetLiftSF: null, carpetLiftFraction: null, padRemovedSF: null, padRemovedFraction: null,
  };
}

const BATHROOM = 0;
const BEDROOM = 1;
// Exactly the two rooms of the report: the action stated for one of them and not for the other.
const reportedRooms = extractionWith([
  room("Basement Bathroom", { flooring: [removalFlooring()], baseboard: [extractedBaseboard()] }),
  room("Basement Bedroom", { flooring: [removalFlooring()], baseboard: [extractedBaseboard({ action: "REMOVE_AND_REPLACE" })] }),
]);

const BB_ACTION = "room:0:baseboard:0:action";
const BB_HEIGHT = "room:0:baseboard:0:heightIn";

const bbOpen = nextQuestions(claim, withDerivedFields(reportedRooms)).map((q) => q.id);
check(
  bbOpen.includes(BB_ACTION),
  `a baseboard record with no action is asked what is happening to it (asked: ${bbOpen.filter((id) => id.includes("baseboard")).join(", ") || "nothing at all about the baseboard"})`,
);
// And only that, for now — material and height both depend on the answer, so neither can be queued yet.
check(!bbOpen.includes(BB_HEIGHT), "and not its height in the same breath — that only applies once it is being replaced");

/*
  The answer that was never available: replacing it surfaces the height — the question the bedroom
  got and the bathroom did not.
*/
const bbReplacing = resolveRound(claim, reportedRooms, { [BB_ACTION]: "Removed and replaced" });
check(
  bbReplacing.extraction.rooms[BATHROOM].baseboard[0].action === "REMOVE_AND_REPLACE",
  `answering it records the action (got ${bbReplacing.extraction.rooms[BATHROOM].baseboard[0].action})`,
);
check(
  bbReplacing.questions.some((q) => q.id === BB_HEIGHT),
  `and surfaces the height in the same round (open: ${bbReplacing.questions.map((q) => q.id).filter((id) => id.includes("baseboard")).join(", ") || "nothing"})`,
);

// Detached-only ends somewhere else entirely, and must not ask for a height it will never use.
const bbDetaching = resolveRound(claim, reportedRooms, { [BB_ACTION]: "Detached and reset on repairs" });
const detached = bbDetaching.extraction.rooms[BATHROOM].baseboard[0];
check(
  detached.action === "DETACH_AND_RESET" && detached.disposition === "SALVAGE_DRY",
  `detached-only records the action and the salvage it implies (got ${JSON.stringify(detached)})`,
);
check(!bbDetaching.questions.some((q) => q.id === BB_HEIGHT), "and asks no height for a baseboard going back down as it is");

/*
  The asymmetry itself, as the property it violated: the room whose action extraction captured and
  the room whose it didn't must end up describing the same job, once both have been asked.
*/
const bbBoth = runToCompletion(claim, reportedRooms, (q) => {
  if (!q.id.includes(":baseboard:")) return undefined;
  if (q.id.endsWith(":action")) return "Removed and replaced";
  if (q.id.endsWith(":material")) return "MDF with profile";
  return undefined;
});
check(bbBoth.ok, `the reported claim completes (stuck on: ${(bbBoth.stuck ?? []).join(", ") || "n/a"})`);
const bath = bbBoth.extraction.rooms[BATHROOM].baseboard[0];
const bed = bbBoth.extraction.rooms[BEDROOM].baseboard[0];
check(
  bath.action === "REMOVE_AND_REPLACE" && bed.action === "REMOVE_AND_REPLACE",
  `both rooms end up removed-and-replaced (bathroom ${bath.action}, bedroom ${bed.action})`,
);
check(
  bath.heightIn !== null && bed.heightIn !== null,
  `and both end up with a height for what is going back in (bathroom ${bath.heightIn}, bedroom ${bed.heightIn})`,
);
check(
  bath.material === bed.material && bath.mdfProfile === bed.mdfProfile,
  `described identically otherwise (bathroom ${bath.material}/${bath.mdfProfile}, bedroom ${bed.material}/${bed.mdfProfile})`,
);

/*
  The general form, over the fixtures carrying every kind of record: whatever the PM answers, a
  completed gap-check cannot leave behind a baseboard that never said what was happening to it.
  Everything downstream keyed on the action — the scope document's Repair portion, the Finish
  Carpentry order — renders nothing at all for such a record, silently.
*/
for (const [label, choose] of [
  ["first-option answers", () => undefined],
  ["last-option answers", (q) => (q.kind.type === "choice" ? q.kind.options[q.kind.options.length - 1] : undefined)],
]) {
  const done = runToCompletion(claim, twoRooms, choose);
  const unanswered = done.extraction.rooms.flatMap((r) => r.baseboard.filter((b) => b.action === null).map(() => r.roomName));
  check(unanswered.length === 0, `no baseboard finishes gap-check without an action, on ${label} (left null in: ${unanswered.join(", ")})`);
}

/*
  The claim-level asbestos question reads a baseboard's disposition to decide whether there is any
  removal work at all, and answering the action rewrites that disposition to match. So the fixture
  that matters is one where the baseboard is the ONLY removal signal in a pre-1990 building: that is
  where "there is removal work" could flip to false mid-round and take an already-asked question off
  the screen with it.
*/
const asbestosEra = extractionWith(
  [room("Bathroom", { baseboard: [extractedBaseboard({ disposition: "REMOVE_AND_DISPOSE" })] })],
  { yearOfBuilding: 1980 },
);
const bbPremature = findPrematureQuestions(claim, asbestosEra);
check(
  bbPremature.length === 0,
  `answering the baseboard action takes no other question off the screen\n         ${bbPremature.join("\n         ")}`,
);

/* ── A room's baseboard is asked about once, however many records it is split into ─────────────── */

/*
  The owner's office claim, 2026-10-15: "tear out the affected baseboards on the exterior wall plus
  one interior wall" and, for the repair, "detach and reset the remaining baseboards". Two records,
  one room — and "What material is the baseboard?" and the shoe mold question were each asked twice,
  word for word. "Unnecessary", "awkward". Material, height and shoe mold are facts about the room's
  baseboard, so each is asked once and lands on every record waiting on it.
*/
const OFFICE_WALL = { wallMaterial: "DRYWALL", drywallBeingRemoved: true, insulationAffected: false, insulationType: null, insulationRValue: null, floodCutHeightIn: null, cutHeight: "TWO_FOOT", cutRunFt: 12, cutRunFraction: null };
const officeRoom = (name, baseboard) => room(name, { walls: [{ ...OFFICE_WALL }], baseboard });
const tornOut = (o = {}) => extractedBaseboard({ action: "REMOVE_AND_REPLACE", disposition: "REMOVE_AND_DISPOSE", ...o });
const resetOnRepair = (o = {}) => extractedBaseboard({ action: "DETACH_AND_RESET", disposition: "SALVAGE_DRY", ...o });
const office = extractionWith([officeRoom("Office", [tornOut(), resetOnRepair()])]);
const bbIds = (qs, room = 0) => qs.map((q) => q.id).filter((id) => id.startsWith(`room:${room}:baseboard:`));
const endingIn = (ids, field) => ids.filter((id) => id.endsWith(`:${field}`));

{
  const asked = nextQuestions(claim, withDerivedFields(office));
  const ids = bbIds(asked);
  check(endingIn(ids, "material").length === 1, `office: the baseboard material is asked once for the room (asked: ${ids.join(", ")})`);
  check(endingIn(ids, "shoeMold").length === 1, `office: the shoe mold question is asked once for the room (asked: ${ids.join(", ")})`);
  check(
    endingIn(ids, "heightIn").length === 1 && endingIn(ids, "heightIn")[0] === "room:0:baseboard:0:heightIn",
    `office: the height is asked of the baseboard being replaced only (asked: ${endingIn(ids, "heightIn").join(", ")})`,
  );
  const prompt = (field) => asked.find((q) => q.id.endsWith(`:${field}`) && q.id.startsWith("room:0:baseboard:"))?.prompt;
  check(prompt("material") === "What material are the baseboards in this room?", `office: the material question says it is about the room's baseboards (got "${prompt("material")}")`);
  check(
    prompt("shoeMold") === "Is there shoe mold or quarter round coming off with the baseboards in this room?",
    `office: so does the shoe mold question (got "${prompt("shoeMold")}")`,
  );

  // Answered once, on screen, and folded in the way the page folds it.
  const answers = Object.fromEntries(
    asked.filter((q) => q.id.startsWith("room:0:baseboard:")).map((q) => [q.id, q.id.endsWith(":material") ? "MDF with profile" : q.id.endsWith(":heightIn") ? "4.25" : "yes"]),
  );
  const done = resolveRound(claim, office, answers);
  const [torn, reset] = done.extraction.rooms[0].baseboard;
  check(
    torn.material === "MDF" && torn.mdfProfile === "PROFILE" && reset.material === "MDF" && reset.mdfProfile === "PROFILE",
    `office: one material answer lands on both records (got ${torn.material}/${torn.mdfProfile} and ${reset.material}/${reset.mdfProfile})`,
  );
  check(torn.shoeMold === true && reset.shoeMold === true, `office: and one shoe mold answer on both (got ${torn.shoeMold}, ${reset.shoeMold})`);
  check(torn.heightIn === 4.25 && reset.heightIn === null, `office: the height only on the one being replaced (got ${torn.heightIn}, ${reset.heightIn})`);
  check(bbIds(done.questions).length === 0, `office: and nothing about the baseboard is left to ask (open: ${bbIds(done.questions).join(", ")})`);
  check(
    torn.action === "REMOVE_AND_REPLACE" && reset.action === "DETACH_AND_RESET",
    "office: each record keeps its own action — that is what tells them apart",
  );

  // Over a whole run, not just the first round: neither fact comes back for the second record later.
  const run = runToCompletion(claim, office);
  check(run.ok, `office: the claim completes (stuck on: ${(run.stuck ?? []).join(", ") || "n/a"})`);
  const everAsked = run.seen.flat().filter((id) => id.startsWith("room:0:baseboard:"));
  check(
    endingIn(everAsked, "material").length === 1 && endingIn(everAsked, "shoeMold").length === 1,
    `office: across every round, material and shoe mold are each asked once (asked: ${everAsked.join(", ")})`,
  );
  const premature = findPrematureQuestions(claim, office);
  check(premature.length === 0, `office: answering one baseboard question takes no other off the screen\n         ${premature.join("\n         ")}`);
}

// Three records, one still without an action: it is asked that first, and the room's questions follow it.
{
  const mixed = extractionWith([officeRoom("Office", [extractedBaseboard(), tornOut(), resetOnRepair()])]);
  const first = bbIds(nextQuestions(claim, withDerivedFields(mixed)));
  check(
    first.length === 1 && first[0] === "room:0:baseboard:0:action",
    `mixed: a record with no action is asked that alone, and the room's shared questions wait for it (asked: ${first.join(", ")})`,
  );
  const live = resolveRound(claim, mixed, { "room:0:baseboard:0:action": "Removed and replaced" });
  const after = bbIds(live.questions);
  check(
    endingIn(after, "material").length === 1 && endingIn(after, "heightIn").length === 1,
    `mixed: once it is answered, material and height are asked once for all three, on the same screen (asked: ${after.join(", ")})`,
  );
  const answered = resolveRound(claim, mixed, {
    "room:0:baseboard:0:action": "Removed and replaced",
    ...Object.fromEntries(live.questions.filter((q) => q.id.startsWith("room:0:baseboard:")).map((q) => [q.id, q.id.endsWith(":heightIn") ? "3.5" : q.kind.type === "choice" ? "Flat MDF" : "no"])),
  });
  const bbs = answered.extraction.rooms[0].baseboard;
  check(bbs.every((b) => b.material === "MDF" && b.mdfProfile === "FLAT"), `mixed: the material reaches all three (got ${bbs.map((b) => b.material).join(", ")})`);
  check(bbs[0].heightIn === 3.5 && bbs[1].heightIn === 3.5 && bbs[2].heightIn === null, `mixed: the height both replacements (got ${bbs.map((b) => b.heightIn).join(", ")})`);
  check(findPrematureQuestions(claim, mixed).length === 0, "mixed: nothing vanishes mid-round");
}

// Two rooms, each split in two: each room is asked once, and each answer stays in its own room.
{
  const twoOffices = extractionWith([officeRoom("Office", [tornOut(), resetOnRepair()]), officeRoom("Den", [tornOut(), resetOnRepair()])]);
  const asked = nextQuestions(claim, withDerivedFields(twoOffices));
  for (const n of [0, 1]) {
    const ids = bbIds(asked, n);
    check(endingIn(ids, "material").length === 1 && endingIn(ids, "shoeMold").length === 1, `two rooms: room ${n} is asked material and shoe mold once each (asked: ${ids.join(", ")})`);
  }
  const den = applyAnswer(withDerivedFields(twoOffices), "room:0:baseboard:0:material", "Solid wood");
  check(
    den.rooms[0].baseboard.every((b) => b.material === "SOLID_WOOD") && den.rooms[1].baseboard.every((b) => b.material === null),
    "two rooms: the office's answer does not reach the den",
  );
  // "Apply to all rooms" still finds the other room's question, and through it every record there.
  const siblings = siblingQuestionIds("room:0:baseboard:0:material", asked);
  check(siblings.length === 1 && siblings[0] === "room:1:baseboard:0:material", `two rooms: apply-to-all-rooms offers the den's one question (got ${siblings.join(", ")})`);
}

// A record whose material is already known keeps it; the room's question is about the rest.
{
  const knownWood = extractionWith([officeRoom("Office", [tornOut({ material: "SOLID_WOOD" }), resetOnRepair(), extractedBaseboard({ action: "FINISH_ONLY" })])]);
  const asked = nextQuestions(claim, withDerivedFields(knownWood));
  const material = asked.filter((q) => q.id.startsWith("room:0:baseboard:") && q.id.endsWith(":material"));
  check(
    material.length === 1 && material[0].id === "room:0:baseboard:1:material" && material[0].prompt === "What material are the other baseboards in this room?",
    `known material: one question, for the two without a material (got ${material.map((q) => `${q.id} "${q.prompt}"`).join(", ")})`,
  );
  const after = applyAnswer(withDerivedFields(knownWood), "room:0:baseboard:1:material", "Flat MDF");
  const [wood, reset, finish] = after.rooms[0].baseboard;
  check(wood.material === "SOLID_WOOD" && wood.mdfProfile === null, `known material: the solid wood record is not overwritten (got ${wood.material}/${wood.mdfProfile})`);
  check(reset.material === "MDF" && finish.material === "MDF", `known material: the other two take the answer (got ${reset.material}, ${finish.material})`);
  // Even addressed to the known record directly, a shared answer never reaches past the records waiting on it.
  const direct = applyAnswer(withDerivedFields(knownWood), "room:0:baseboard:0:heightIn", "5");
  check(direct.rooms[0].baseboard[0].heightIn === 5, "known material: a height for the one replacement lands on it");

  // The finish-only coat is a different shoe mold question from one coming off — never folded together.
  const shoe = asked.filter((q) => q.id.startsWith("room:0:baseboard:") && q.id.endsWith(":shoeMold"));
  check(shoe.length === 2, `known material: the shoe coming off and the shoe's final coat are asked apart (asked: ${shoe.map((q) => q.prompt).join(" | ")})`);
  const removalShoe = applyAnswer(withDerivedFields(knownWood), shoe[0].id, "yes").rooms[0].baseboard;
  check(removalShoe[0].shoeMold === true && removalShoe[1].shoeMold === true && removalShoe[2].shoeMold === null, "known material: answering the shoe coming off leaves the final-coat question open");
}

// Records the transcript gave different materials are different baseboard: each is asked its own height and shoe mold, by name.
{
  const twoKinds = extractionWith([officeRoom("Office", [tornOut({ material: "MDF" }), tornOut({ material: "SOLID_WOOD" })])]);
  const asked = nextQuestions(claim, withDerivedFields(twoKinds)).filter((q) => q.id.startsWith("room:0:baseboard:"));
  const heights = asked.filter((q) => q.id.endsWith(":heightIn"));
  check(
    heights.length === 2 && heights[0].prompt === "What height is the MDF baseboard, in inches?" && heights[1].prompt === "What height is the solid wood baseboard, in inches?",
    `different materials: each is asked its height, named (got ${heights.map((q) => `"${q.prompt}"`).join(", ")})`,
  );
  const one = applyAnswer(withDerivedFields(twoKinds), heights[0].id, "3");
  check(one.rooms[0].baseboard[0].heightIn === 3 && one.rooms[0].baseboard[1].heightIn === null, "different materials: one height does not reach the other");
  check(findPrematureQuestions(claim, twoKinds).length === 0, "different materials: nothing vanishes mid-round");

  // One stated, one not: asked as one room, and the room's height is given before the material splits them.
  const oneStated = extractionWith([officeRoom("Office", [tornOut({ material: "MDF" }), tornOut()])]);
  const round = nextQuestions(claim, withDerivedFields(oneStated)).filter((q) => q.id.startsWith("room:0:baseboard:"));
  check(endingIn(round.map((q) => q.id), "heightIn").length === 1, `one stated: the height is asked once (asked: ${round.map((q) => q.id).join(", ")})`);
  const answeredApart = resolveRound(claim, oneStated, Object.fromEntries(round.map((q) => [q.id, q.id.endsWith(":heightIn") ? "4" : q.kind.type === "choice" ? "Solid wood" : "no"])));
  check(
    answeredApart.extraction.rooms[0].baseboard.every((b) => b.heightIn === 4),
    `one stated: the room's height reaches both even when the material answer then says they differ (got ${answeredApart.extraction.rooms[0].baseboard.map((b) => b.heightIn).join(", ")})`,
  );
  check(bbIds(answeredApart.questions).length === 0, `one stated: and nothing is asked again (open: ${bbIds(answeredApart.questions).join(", ")})`);
  check(findPrematureQuestions(claim, oneStated).length === 0, "one stated: nothing vanishes mid-round");
}

/* ── Nothing is asked before it is known to apply ──────────────────────────────────────────────── */

/* ── Follow-ups arrive on the answer, not on the next submit ───────────────────────────────────── */

/*
  `resolveRound` is what the claim page renders from: it folds the answers on screen into a draft and
  re-runs the engine, so a dependent question appears the moment its trigger is answered rather than
  one press of Continue later. These check that directly, because the whole complaint was about WHEN
  a question shows up, and the round-at-a-time loop above cannot see timing at all.
*/
const windowRoom = extractionWith([everyRecordRoom("Study")]);
const WINDOWS_PRESENT = "room:0:windowCleaning:present";
const WINDOW_COUNTS = "room:0:windowCleaning:counts";

const beforeWindows = resolveRound(claim, windowRoom, {});
check(
  beforeWindows.questions.some((q) => q.id === WINDOWS_PRESENT),
  "the window presence question is open before anything is answered",
);
check(
  !beforeWindows.questions.some((q) => q.id === WINDOW_COUNTS),
  "and the size tally is not, since nobody has said there are windows",
);

// The same round, with only that one answer added — no submit in between.
const afterYes = resolveRound(claim, windowRoom, { [WINDOWS_PRESENT]: "Yes" });
check(
  afterYes.questions.some((q) => q.id === WINDOW_COUNTS),
  "answering yes surfaces the size tally in the same round",
);

/*
  An answered question stays on screen.

  Folding an answer into the draft stops the engine asking, so the OPEN list loses it immediately —
  and rendering that list alone made each question vanish the moment it was answered, taking the
  answer with it. Nothing could be re-read or corrected. `display` is what the form renders.
*/
check(
  !afterYes.questions.some((q) => q.id === WINDOWS_PRESENT),
  "an answered question leaves the open list",
);
check(
  afterYes.display.some((q) => q.id === WINDOWS_PRESENT),
  "but stays on screen so it can be re-read and changed",
);
check(
  afterYes.display.some((q) => q.id === WINDOW_COUNTS),
  "alongside the follow-up it revealed",
);
// First-seen order: the trigger keeps its place and the follow-up lands after it, rather than the
// form reshuffling into answered-then-open every time somebody taps something.
const presentAt = afterYes.display.findIndex((q) => q.id === WINDOWS_PRESENT);
const countsAt = afterYes.display.findIndex((q) => q.id === WINDOW_COUNTS);
check(presentAt < countsAt, `the follow-up renders after its trigger (${presentAt} then ${countsAt})`);

const afterNo = resolveRound(claim, windowRoom, { [WINDOWS_PRESENT]: "No" });
check(
  !afterNo.questions.some((q) => q.id === WINDOW_COUNTS),
  "answering no never surfaces it",
);

/*
  Retracting an answer must retract what it pulled in.

  The counts stay in the answers map — the PM may flip back — but they must not reach the tree once
  the question that justified them has stopped being asked. Applying the whole answer map blindly is
  what would record windows for a room the PM just said has none.
*/
const retracted = resolveRound(claim, windowRoom, { [WINDOWS_PRESENT]: "No", [WINDOW_COUNTS]: "SF_3_9:4" });
check(
  !retracted.applied.some((q) => q.id === WINDOW_COUNTS),
  "a tally typed then retracted is never folded into the tree",
);
check(
  totalWindowsToClean(retracted.extraction.rooms[0].windowCleaningCounts) === 0,
  `and the room records no windows (got ${JSON.stringify(retracted.extraction.rooms[0].windowCleaningCounts)})`,
);

/* ── Windows of different sizes ─────────────────────────────────────────────────────────────────── */

/*
  The reported limitation: "if i said 2 windows i couldnt say 2 different sizes". One tally, several
  bands, so a room with a mix survives into the scope at the right rates.
*/
const mixed = resolveRound(claim, windowRoom, {
  [WINDOWS_PRESENT]: "Yes",
  [WINDOW_COUNTS]: "SF_10_20:2,SF_41_60:1",
});
const counts = mixed.extraction.rooms[0].windowCleaningCounts;
check(counts?.SF_10_20 === 2 && counts?.SF_41_60 === 1, `two size bands are both recorded (got ${JSON.stringify(counts)})`);
check(totalWindowsToClean(counts) === 3, `and total three windows (got ${totalWindowsToClean(counts)})`);
check(counts?.SF_3_9 === undefined, "with untouched bands left absent rather than zeroed in");

// All zeroes is a real answer — the PM opened the tally and said none of any size.
const noneOfAny = resolveRound(claim, windowRoom, { [WINDOWS_PRESENT]: "Yes", [WINDOW_COUNTS]: "" });
check(
  !noneOfAny.questions.some((q) => q.id === WINDOW_COUNTS),
  "an all-zero tally closes the question rather than re-asking for ever",
);

/* ── A sub-room inherits, rather than being asked all over again ───────────────────────────────── */

/*
  A closet drawn inside a bedroom is one space for most of what gap-check asks: same ceiling, same
  drying setup, same windows. Its own flooring and door still get asked about, because those really
  do differ. Nesting reaches the engine through the moisture map's `parentRoomKey` — see MoistureDerived.
*/
const nested = extractionWith([everyRecordRoom("Bedroom"), everyRecordRoom("Bedroom Closet")]);
const nestedSuggestions = {
  bedroom: { equipment: {}, floorSquareFeet: null, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: null },
  "bedroom closet": { equipment: {}, floorSquareFeet: null, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: "bedroom" },
};

const nestedIds = nextQuestions(claim, withDerivedFields(nested), nestedSuggestions).map((q) => q.id);
const askedOf = (roomIndex) => nestedIds.filter((id) => id.startsWith(`room:${roomIndex}:`));

for (const roomWide of ["ceiling:0:finish", "windowCleaning:present", "contents:size", "floorRegistersDetached"]) {
  check(
    askedOf(0).some((id) => id === `room:0:${roomWide}`),
    `the parent room is still asked ${roomWide} (asked: ${askedOf(0).join(", ")})`,
  );
  check(
    !askedOf(1).some((id) => id === `room:1:${roomWide}`),
    `the closet is not asked ${roomWide} again (asked: ${askedOf(1).join(", ")})`,
  );
}

// What is recorded IN the closet still gets asked — the point is inheritance, not silence.
check(
  askedOf(1).some((id) => id.includes(":flooring:")),
  `the closet is still asked about its own flooring (asked: ${askedOf(1).join(", ")})`,
);
check(
  askedOf(1).some((id) => id.includes(":door:")),
  `and its own door (asked: ${askedOf(1).join(", ")})`,
);

/* ── The moisture map has to find the room ─────────────────────────────────────────────────────── */

/*
  The sketch is labelled standing in the room ("Bedroom"); the transcript describes it in context
  ("Main Bedroom"). An exact key lookup missed, and a miss is invisible — the question just arrives
  with no measured default, looking exactly like a room nobody mapped. That was the report: "the
  moisture map isn't coming up, it's asking me to highlight again", while the closet in the same
  claim was pre-filled because its two names happened to agree.
*/
const mapped = { bedroom: { equipment: {}, floorSquareFeet: 210, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: null } };
const loose = extractionWith([everyRecordRoom("Main Bedroom")]);
const looseExtraction = nextQuestions(claim, withDerivedFields(loose), mapped).find((q) => q.id === "room:0:waterExtraction:required");
check(looseExtraction !== undefined, "the extraction question is asked for a loosely-named room");

const withDefault = nextQuestions(
  claim,
  withDerivedFields(applyAnswer(withDerivedFields(loose), "room:0:waterExtraction:required", "Yes")),
  mapped,
).find((q) => q.id === "room:0:waterExtraction:sf");
check(
  withDefault?.defaultValue === "210 SF",
  `"Main Bedroom" picks up the map's "Bedroom" measurement (got ${withDefault?.defaultValue ?? "no default"})`,
);

/*
  The wall-cut run takes its default from the map too.

  Reported alongside the extraction default: "wall cuts also did not populate from the moisture map
  sketch made originally." Same root cause — the lookup, not the arithmetic. `affectedLengthFeet` was
  computing correctly all along; the room it belonged to simply could not be found, and a missing
  default is indistinguishable from a room nobody mapped.
*/
const cutRunClaim = { ...claim, scopePhases: ["EMERGENCY", "REPAIR"] };
const cutRunMap = {
  bedroom: { equipment: {}, floorSquareFeet: null, wallRunFeet: 31.5, ceilingSquareFeet: null, parentRoomKey: null },
};
const cutRoom = extractionWith([
  room("Main Bedroom", {
    walls: [
      {
        wallMaterial: "DRYWALL", drywallBeingRemoved: true, insulationAffected: false, insulationType: null,
        insulationRValue: null, floodCutHeightIn: null, cutHeight: "TWO_FOOT", cutRunFt: null, cutRunFraction: null,
      },
    ],
  }),
]);
const cutRunQ = nextQuestions(cutRunClaim, withDerivedFields(cutRoom), cutRunMap).find((q) => q.id === "room:0:wall:0:cutRunFt");
check(cutRunQ !== undefined, "the cut-run question is asked for a 2-foot cut");
check(
  cutRunQ?.defaultValue === "31.5 LF",
  `and is pre-filled from the map's measured wall run (got ${cutRunQ?.defaultValue ?? "no default"})`,
);
check(
  (cutRunQ?.prompt ?? "").includes("31.5"),
  `with the prompt saying where the figure came from (got "${(cutRunQ?.prompt ?? "").slice(-70)}")`,
);

/*
  Ambiguity must NOT resolve. "Bedroom" is inside both "Main Bedroom" and "Bedroom Closet", and
  guessing would attach a closet's readings to a bedroom — a wrong default is worse than none,
  because nobody re-checks a number the tool filled in.
*/
const ambiguous = {
  "main bedroom": { equipment: {}, floorSquareFeet: 210, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: null },
  "bedroom closet": { equipment: {}, floorSquareFeet: 16, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: null },
};
const bare = extractionWith([everyRecordRoom("Bedroom")]);
const ambiguousDefault = nextQuestions(
  claim,
  withDerivedFields(applyAnswer(withDerivedFields(bare), "room:0:waterExtraction:required", "Yes")),
  ambiguous,
).find((q) => q.id === "room:0:waterExtraction:sf");
check(
  ambiguousDefault?.defaultValue === undefined,
  `an ambiguous name gets no default rather than the wrong one (got ${ambiguousDefault?.defaultValue ?? "none"})`,
);

/* ── The rooms' dehumidifiers add up to the job's ──────────────────────────────────────────────── */

/*
  Seen on a basement claim: the questions screen suggested 2 + 1 + 1 = 4 dehumidifiers across three
  wet rooms, while the sketch's moisture panel sized the same map at 2 for the whole job. Each room was
  sized on its own volume and rounded up, so two small rooms needing a sixth of a machine each got a
  whole one. Dehumidifiers are sized once over the drying chamber (`claimEquipment`), so the rooms'
  suggestions are that total dealt out — the same split the sketch draws. Air movers are per room and
  already agreed.

  A big rec room and two small rooms off it, 8 ft ceilings, Class 2, medium LGR (70 PPD a unit):
  4,032 + 576 + 640 = 5,248 cu ft, 105 PPD, 2 units. Alone: 81 PPD = 2, 11.5 = 1, 12.8 = 1.
*/
{
  const PX = mod.PIXELS_PER_FOOT;
  const box = (id, name, x, y, wFeet, hFeet) => ({
    id,
    name,
    vertices: [[x, y], [x + wFeet * PX, y], [x + wFeet * PX, y + hFeet * PX], [x, y + hFeet * PX]].map(([vx, vy], i) => ({ id: `${id}-v${i}`, x: vx, y: vy })),
    ceilingHeightFeet: 8, ceilingType: "flat", ceilingPeakFeet: null, stairs: null, parentRoomId: null, nestingOptOut: false, symbols: [], freeCabinets: [],
  });
  // Every cell of a w x h ft floor, or the first `rows` rows of it (cells are a quarter foot).
  const paint = (wFeet, hFeet, rows = hFeet * 4) => {
    const cells = [];
    for (let col = 0; col < wFeet * 4; col++) for (let row = 0; row < rows; row++) cells.push(`${col},${row}`);
    return cells;
  };
  // Wet to 2 ft: a wet wall that adds no area above the base, so each room's movers are base + floor.
  const wetWall = (room) => ({ id: `${room.id}-r`, wallId: room.vertices[0].id, startT: 0, endT: 1, affectedHeightFeet: 2, material: "drywall", reading: 4, dryStandard: 0.75 });

  const rec = box("rec", "Rec Room", 0, 0, 24, 21);
  const hall = box("hall", "Hallway", 24 * PX, 0, 4, 18);
  const mech = box("mech", "Mechanical Room", 28 * PX, 0, 8, 10);
  const sketch = { rooms: [rec, hall, mech] };
  const map = mod.emptyMoistureMap();
  map.rooms.rec = { ...mod.emptyRoomMoisture(), wallReadings: [wetWall(rec)], floorCells: paint(6, 8) };
  map.rooms.hall = { ...mod.emptyRoomMoisture(), wallReadings: [wetWall(hall)], floorCells: paint(4, 18) };
  map.rooms.mech = { ...mod.emptyRoomMoisture(), wallReadings: [wetWall(mech)], floorCells: paint(8, 10) };

  // The case itself: the job is 2, and the rooms sized one by one come to 4.
  const job = mod.claimEquipment(sketch, map, mod.DEFAULT_EQUIPMENT_SETTINGS);
  const alone = job.rooms.map((r) => r.dehumidifiers.units);
  check(job.totalDehumidifiers.units === 2, `the panel sizes the job at 2 dehumidifiers (got ${job.totalDehumidifiers.units})`);
  check(alone.join("+") === "2+1+1", `and each room sized alone would come to 2+1+1 = 4 (got ${alone.join("+")})`);

  const equipmentRecords = [
    { type: "air movers", quantity: null, holeCount: null },
    { type: "dehumidifiers", quantity: null, holeCount: null },
  ];
  const basement = extractionWith(["Mechanical Room", "Hallway", "Rec Room"].map((name) => room(name, { equipment: equipmentRecords })));
  const suggestions = mod.equipmentSuggestionsFor(sketch, map, []);
  const planQuestions = (s, extraction = basement) =>
    nextQuestions(claim, withDerivedFields(extraction), s).filter((q) => q.kind.type === "equipmentPlan");
  const suggestedFor = (questions, unit) => Object.fromEntries(questions.filter((q) => q.kind.unit === unit).map((q) => [q.roomName, q.kind.suggested]));

  const asked = planQuestions(suggestions);
  const dehus = suggestedFor(asked, "dehumidifiers");
  const dehuTotal = Object.values(dehus).reduce((s, n) => s + n, 0);
  check(
    dehuTotal === job.totalDehumidifiers.units,
    `the questions' dehumidifier suggestions add up to the panel's job total of ${job.totalDehumidifiers.units} (got ${JSON.stringify(dehus)})`,
  );

  // Dealt out the way the sketch draws them, room for room.
  const drawn = Object.fromEntries(mod.sketchDryingPlan(sketch, map, mod.DEFAULT_EQUIPMENT_SETTINGS).rooms.map((r) => [r.roomName, r.dehumidifierUnits]));
  check(
    ["Rec Room", "Hallway", "Mechanical Room"].every((name) => dehus[name] === drawn[name]),
    `each room is suggested what the sketch's plan puts in it (asked ${JSON.stringify(dehus)}, drawn ${JSON.stringify(drawn)})`,
  );

  // Air movers stay per room, and still add up: 2 + 3 + 3 = 8.
  const movers = suggestedFor(asked, "air movers");
  check(
    JSON.stringify(movers) === JSON.stringify({ "Mechanical Room": 3, Hallway: 3, "Rec Room": 2 }) && job.totalAirMovers === 8,
    `air movers are unchanged, 3 + 3 + 2 = 8 (got ${JSON.stringify(movers)}, panel ${job.totalAirMovers})`,
  );

  // A room whose share is none is told why, rather than "the moisture map suggests 0".
  const hallDehu = asked.find((q) => q.roomName === "Hallway" && q.kind.unit === "dehumidifiers");
  check(
    hallDehu !== undefined && !/suggests 0\b/.test(hallDehu.prompt) && /whole job/.test(hallDehu.prompt),
    `a room with no share says the job's units are placed elsewhere (got "${hallDehu?.prompt ?? "no question"}")`,
  );

  /*
    Answered stays answered. The page retires each answered suggestion by room and type
    (`equipmentSuggestionKey`), with no number in the key — so a claim answered before the shares
    changed, here the PM's own 1 + 1 + none, gets nothing back, plan or confirm-or-suggest.
  */
  const answers = Object.fromEntries(
    asked.filter((q) => q.kind.unit === "dehumidifiers").map((q) => [q.id, { "Mechanical Room": "1", Hallway: "1", "Rec Room": "none" }[q.roomName]]),
  );
  const round = resolveRound(claim, basement, answers, suggestions);
  const retired = round.applied.map(mod.equipmentSuggestionKey).filter((key) => key !== null);
  check(retired.length === 3, `each answered dehumidifier question retires its suggestion (got ${retired.join(", ")})`);
  const after = nextQuestions(claim, withDerivedFields(round.extraction), mod.equipmentSuggestionsFor(sketch, map, retired));
  const dehuAgain = after.filter((q) => q.id.includes(":equipment:") && q.kind.unit === "dehumidifiers");
  check(dehuAgain.length === 0, `no dehumidifier question comes back once answered (got ${dehuAgain.map((q) => q.id).join(", ")})`);

  // A stated count under a room's share is still checked once, and only once.
  const underShare = extractionWith([
    room("Rec Room", { equipment: [{ type: "dehumidifiers", quantity: 1, holeCount: null }] }),
    room("Hallway", { equipment: [{ type: "dehumidifiers", quantity: 1, holeCount: null }] }),
  ]);
  const checks = nextQuestions(claim, withDerivedFields(underShare), suggestions).filter((q) => q.kind.type === "confirmOrSuggest");
  check(
    checks.length === 1 && checks[0].roomName === "Rec Room" && checks[0].kind.suggested === 2,
    `1 stated against a share of 2 is checked; 1 against a share of none is not (got ${checks.map((q) => `${q.roomName}:${q.kind.suggested}`).join(", ")})`,
  );
  const keptRetired = checks.map(mod.equipmentSuggestionKey);
  const recheck = nextQuestions(claim, withDerivedFields(underShare), mod.equipmentSuggestionsFor(sketch, map, keptRetired)).filter(
    (q) => q.kind.type === "confirmOrSuggest",
  );
  check(recheck.length === 0, `and kept, it is not asked again (got ${recheck.map((q) => q.id).join(", ")})`);
}

/* ── Insulation type, and the R-value that depends on it ───────────────────────────────────────── */

/*
  The R-value options are DIFFERENT per type — batt is picked by R-value off the label, blown-in by
  the depth you can measure on site — so there is no honest set of options to offer before the type
  is known. That makes this the same conditional shape as the ceiling texture pair, and it is checked
  the same way: on the pending list, not on the screen.
*/
const wallRoom = extractionWith([everyRecordRoom("Study")]);
const AFFECTED = "room:0:wall:0:insulationAffected";
const TYPE = "room:0:wall:0:insulationType";
const RVALUE = "room:0:wall:0:insulationRValue";

const noType = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes" });
check(noType.questions.some((q) => q.id === TYPE), "the wall insulation type is asked once it is affected");
check(!noType.questions.some((q) => q.id === RVALUE), "and the R-value is not, with no type to size it against");

const batt = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes", [TYPE]: "Fiberglass batt" });
const battQ = batt.questions.find((q) => q.id === RVALUE);
check(battQ !== undefined, "batt surfaces the R-value question in the same round");
check(
  JSON.stringify(battQ?.kind.options) === JSON.stringify(["R12", "R14", "R20", "R24"]),
  `batt offers its own R-values (got ${JSON.stringify(battQ?.kind.options)})`,
);

const blown = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes", [TYPE]: "Blown-in" });
const blownQ = blown.questions.find((q) => q.id === RVALUE);
check(blownQ?.prompt.includes("How deep"), `blown-in asks for depth, not an R-value off a label (got "${blownQ?.prompt}")`);
check(
  JSON.stringify(blownQ?.kind.options) ===
    JSON.stringify(['10" — R26', '12" — R30', '14" — R38', '16" — R44', '20" — R50', '24" — R66']),
  `blown-in offers depth-to-R-value (got ${JSON.stringify(blownQ?.kind.options)})`,
);

// The depth is what the PM picks; the R-value is what the scope needs to carry.
const depthAnswered = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes", [TYPE]: "Blown-in", [RVALUE]: '14" — R38' });
check(
  depthAnswered.extraction.rooms[0].walls[0].insulationRValue === "R38",
  `a chosen depth records its R-value (got ${depthAnswered.extraction.rooms[0].walls[0].insulationRValue})`,
);

// No table was given for cellulose or foam, so nothing is invented for them.
for (const type of ["Cellulose", "Foam"]) {
  const other = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes", [TYPE]: type });
  check(!other.questions.some((q) => q.id === RVALUE), `${type} gets no R-value question, since no table covers it`);
}

// The ceiling's pair is the same shape, and was written into a block that could equally have closed
// before a type existed — the wall's did exactly that. Checked separately rather than assumed.
const C_AFFECTED = "room:0:ceiling:0:aboveInsulationAffected";
const C_TYPE = "room:0:ceiling:0:aboveInsulationType";
const C_RVALUE = "room:0:ceiling:0:aboveInsulationRValue";
const ceilBlown = resolveRound(claim, wallRoom, { [C_AFFECTED]: "Yes", [C_TYPE]: "Blown-in" });
const ceilQ = ceilBlown.questions.find((q) => q.id === C_RVALUE);
check(ceilQ !== undefined, "the ceiling insulation R-value question is reachable once its type is known");
check(ceilQ?.prompt.includes("above the ceiling"), `and names its surface (got "${ceilQ?.prompt}")`);
const ceilAnswered = resolveRound(claim, wallRoom, { [C_AFFECTED]: "Yes", [C_TYPE]: "Blown-in", [C_RVALUE]: '20" — R50' });
check(
  ceilAnswered.extraction.rooms[0].ceilings[0].aboveInsulationRValue === "R50",
  `and records it (got ${ceilAnswered.extraction.rooms[0].ceilings[0].aboveInsulationRValue})`,
);

// An unrecognised type must not silently become foam, which is what the old else-branch did.
const garbage = resolveRound(claim, wallRoom, { [AFFECTED]: "Yes", [TYPE]: "Rockwool" });
check(
  garbage.extraction.rooms[0].walls[0].insulationType === null,
  `an unrecognised insulation type is not recorded as foam (got ${garbage.extraction.rooms[0].walls[0].insulationType})`,
);

const premature = findPrematureQuestions(claim, twoRooms);
check(premature.length === 0, `no question is asked before its trigger is settled\n         ${premature.join("\n         ")}`);



/* ── A question already on screen does not move as others are answered ────────────────────────── */

/*
  Reported: "how much extraction" jumping below whatever was answered next — "an annoyance in the
  workflow", and worse than it sounds, because the PM is answering down the page and the thing they
  are reading moves while they read it.

  The cause was the anchor. Every keystroke rebuilds the display list from scratch, and a revealed
  follow-up was placed relative to the next question in its PASS — but a pass only contains questions
  still open, so answering the question directly below removed the very neighbour the follow-up was
  anchored to, and it was re-placed further down.

  The property this checks is not "sf sits at index 1"; it is that answering anything else does not
  move it. That is the invariant the PM actually experiences.
*/
const orderingRoom = extractionWith([
  room("Kitchen", {
    flooring: [{ ...removalFlooring(), type: "LAMINATE", vinylSubtype: null, removalSF: 100 }],
    baseboardConfirmedAbsent: true,
    equipmentAsked: true,
  }),
]);

const positionsWith = (answers) => {
  const ids = resolveRound(claim, orderingRoom, answers).display.map((q) => q.id);
  return new Map(ids.map((id, i) => [id, i]));
};

const justRevealed = positionsWith({ "room:0:waterExtraction:required": "yes" });
check(justRevealed.has("room:0:waterExtraction:sf"), "answering the extraction yes/no reveals the amount question");
check(
  justRevealed.get("room:0:waterExtraction:sf") === justRevealed.get("room:0:waterExtraction:required") + 1,
  `and it lands directly under the question that revealed it (got ${justRevealed.get("room:0:waterExtraction:sf")})`,
);

/*
  Now answer every OTHER question that was on screen, one at a time, and check the amount question
  has not moved for any of them. One at a time on purpose: answering them all at once would hide a
  bug that only fires for a particular neighbour — and the neighbour that broke this was the one
  immediately below.
*/
const settledAnswer = (q) => answerFor(q, () => undefined);
for (const [id] of justRevealed) {
  if (id === "room:0:waterExtraction:sf" || id === "room:0:waterExtraction:required") continue;
  const q = resolveRound(claim, orderingRoom, { "room:0:waterExtraction:required": "yes" }).display.find((d) => d.id === id);
  if (!q) continue;
  const after = positionsWith({ "room:0:waterExtraction:required": "yes", [id]: settledAnswer(q) });
  check(
    after.get("room:0:waterExtraction:sf") === justRevealed.get("room:0:waterExtraction:sf"),
    `answering ${id} does not move the extraction amount (was ${justRevealed.get("room:0:waterExtraction:sf")}, now ${after.get("room:0:waterExtraction:sf")})`,
  );
}

/* ── A revealed follow-up sits beside what revealed it ─────────────────────────────────────────── */

/*
  Reported, and distinct from the smooth-ceiling blocking bug: when a ceiling IS textured, "popcorn
  or knockdown?" appeared "later, disconnected" rather than next to the texture question.

  The cause was ordering, not timing. A question revealed by an answer is generated on a LATER pass
  than the one that revealed it, and the display list appended in first-seen order — so the follow-up
  landed at the bottom of the form, past every other room, reading as a stray question.
*/
const texturedRound = resolveRound(claim, oneRoom, { "room:0:ceiling:0:finish": "Texture" });
const ids = texturedRound.display.map((q) => q.id);
const finishAt = ids.indexOf("room:0:ceiling:0:finish");
const styleAt = ids.indexOf("room:0:ceiling:0:textureStyle");

check(finishAt !== -1 && styleAt !== -1, "a textured ceiling shows both the finish and the style question");
check(styleAt === finishAt + 1, `and the style sits immediately after the finish (finish at ${finishAt}, style at ${styleAt} of ${ids.length})`);

/*
  Not merely "somewhere after". Appending put it last, which is also "after" — the check that matters
  is that nothing unrelated separates them.
*/
check(styleAt !== ids.length - 1 || ids.length === finishAt + 2, "it is placed, not appended to the end of the form");

// The rest of the ceiling's own questions still follow it, so the block reads as one group.
const aboveAt = ids.indexOf("room:0:ceiling:0:aboveInsulationAffected");
check(aboveAt === -1 || aboveAt > styleAt, `the ceiling's remaining questions still follow (above at ${aboveAt})`);


/* ── Baseboard height belongs to the replacement, not to a detach-and-reset ────────────────────── */

/*
  Reported as unconfirmed, and it was real. In the baseboard-ABSENCE chain (a room where extraction
  found no baseboard record at all), the height question rode along with the presence question
  unconditionally — prompt and all: "If it is being replaced, what height is it", a question openly
  admitting it might not apply while still refusing to let the PM past without an answer.

  The probe above never caught it because that chain only fires when a room has NO baseboard record,
  and the fixture rooms all have one. Fixture coverage, again.
*/
const noBaseboardRoom = extractionWith([
  room("Hall", {
    flooring: [everyRecordRoom("x").flooring[0]],
    walls: [everyRecordRoom("x").walls[0]],
    baseboard: [],
  }),
]);

const askedFor = (answers) =>
  resolveRound(claim, noBaseboardRoom, answers).display.map((q) => q.id);

const presenceOnly = askedFor({});
const completeness = resolveRound(claim, noBaseboardRoom, {}).display.find((q) => q.id === "room:0:baseboard:action");
check(completeness !== undefined, `a room with no baseboard record is asked what happens to the trim (asked: ${presenceOnly.join(", ")})`);
check(
  !presenceOnly.includes("room:0:baseboard:present"),
  "and is asked it as ONE question — the separate yes/no is gone, its answer folded into the options",
);

/*
  All three real outcomes plus the one that says the premise is wrong. A PM who can say the trim is
  being detached and reset has already established it exists, so the old yes/no in front of this was
  a question nobody needed — but "there is none here" still has to be sayable, or the room is asked
  for ever about trim it does not have.
*/
for (const option of ["Detached and reset on repairs", "Removed and replaced", "Shoe mold removed and replaced", "No baseboard in this area"]) {
  check(
    (completeness?.kind.options ?? []).includes(option),
    `the completeness question offers "${option}" (offers: ${JSON.stringify(completeness?.kind.options)})`,
  );
}

/*
  "Detached only" said half the job. The work has always been right — off in Emergency, back down in
  Repair — but a PM reading the old label had to already know that, so the reset turning up in the
  repair scope looked like the tool adding work nobody asked for.
*/
check(
  !(completeness?.kind.options ?? []).some((o) => /only$/i.test(o) && /detach/i.test(o)),
  "and never describes a detach as 'only', which reads as the reset being declined",
);

// Saying there is none closes the question rather than leaving the room stuck on it.
const noneHere = resolveRound(claim, noBaseboardRoom, { "room:0:baseboard:action": "No baseboard in this area" });
check(
  !noneHere.questions.some((q) => q.id.includes("baseboard")),
  `answering "no baseboard" closes it (still asked: ${noneHere.questions.filter((q) => q.id.includes("baseboard")).map((q) => q.id).join(", ")})`,
);
check(
  noneHere.extraction.rooms[0].baseboard.length === 0,
  "and invents no baseboard record for a room that just said it has none",
);

check(
  !presenceOnly.some((id) => id.endsWith(":heightIn")),
  `and is NOT asked a height before anyone has said there are baseboards (asked: ${presenceOnly.join(", ")})`,
);

// Detached and reset: the existing baseboard goes back down, so there is no new height to spec.
const detachOnly = askedFor({ "room:0:baseboard:action": "Detached and reset on repairs" });
check(
  !detachOnly.some((id) => id.endsWith(":heightIn")),
  `a detach-and-reset baseboard is never asked its height (asked: ${detachOnly.filter((i) => i.includes("baseboard")).join(", ")})`,
);

// Removed and replaced: a new baseboard is going in, so the height is a real spec decision.
const replaced = askedFor({ "room:0:baseboard:action": "Removed and replaced" });
check(
  replaced.some((id) => id.endsWith(":heightIn")),
  `a removed-and-replaced baseboard IS asked its height (asked: ${replaced.filter((i) => i.includes("baseboard")).join(", ")})`,
);


/* ── Carpet does not disturb the baseboard ────────────────────────────────────────────────────── */

/*
  Vinyl, laminate, hardwood and tile all run to the wall and under the trim, so the baseboard has to
  come off to pull the old floor or lay the new one. Carpet does not: it is stretched onto tack strip
  that sits INSIDE the trim, so it comes up and goes back down without the baseboard being touched.
  Asking about baseboard on a carpet tear-out is a question with no work behind it — and answering it
  puts a detach-and-reset line on the scope for trim nobody is going near.
*/
const bbFor = (extraction) => resolveRound(claim, extraction, {}).display.map((q) => q.id).filter((id) => id.includes("baseboard"));
const floorOnly = (type, extra = {}) =>
  extractionWith([room("Hall", { flooring: [{ ...removalFlooring(), type, vinylSubtype: type === "VINYL" ? "SHEET" : null }], baseboard: [], ...extra })]);

for (const type of ["VINYL", "LAMINATE", "HARDWOOD", "TILE", "CONCRETE"]) {
  check(bbFor(floorOnly(type)).length > 0, `a ${type} tear-out asks about the baseboard`);
}
check(
  bbFor(floorOnly("CARPET")).length === 0,
  `a carpet tear-out does NOT (asked: ${bbFor(floorOnly("CARPET")).join(", ")})`,
);

/*
  Drywall coming off is its own trigger and is untouched by the flooring rule. A carpeted room with a
  flood cut still needs the question — the baseboard sits on the joint the cut runs along — so the
  carpet exclusion must narrow the FLOORING trigger only, not the check as a whole.
*/
const carpetWithCut = extractionWith([
  room("Hall", {
    flooring: [{ ...removalFlooring(), type: "CARPET", vinylSubtype: null }],
    walls: [{ ...everyRecordRoom("x").walls[0], drywallBeingRemoved: true }],
    baseboard: [],
  }),
]);
check(bbFor(carpetWithCut).length > 0, "but a carpeted room with a flood cut still does — drywall is its own trigger");

// Floor registers are under the floor whatever it is made of, so that trigger keeps carpet.
check(
  resolveRound(claim, floorOnly("CARPET"), {}).display.some((q) => q.id.endsWith(":floorRegistersDetached")),
  "and carpet still reaches the floor-register question, which the baseboard rule must not narrow",
);

/* ── Contents: "none" is an answer, not a size ─────────────────────────────────────────────────── */

/*
  Reported: a hallway with only flooring work and nothing said about contents anywhere still demanded
  a contents size. "Small" is not the same answer as "nothing to move" — one bills a contents line
  and the other does not — so the option had to exist rather than the PM inventing a size.
*/
const contentsQ = resolveRound(claim, noBaseboardRoom, {}).display.find((q) => q.id === "room:0:contents:size");
check(contentsQ !== undefined, "a room with work is still asked about contents");
check(
  (contentsQ?.kind.options ?? []).some((o) => o.toLowerCase().startsWith("none")),
  `and can answer that there is nothing to move (options: ${JSON.stringify(contentsQ?.kind.options)})`,
);

const declined = resolveRound(claim, noBaseboardRoom, { "room:0:contents:size": "None — nothing to move" });
check(
  declined.extraction.rooms[0].contents?.manipulationDeclined === true,
  `"none" records manipulation as declined (got ${JSON.stringify(declined.extraction.rooms[0].contents)})`,
);
check(
  declined.extraction.rooms[0].contents?.size == null,
  "and records no size, since there is nothing to size",
);
// A real size must still record as a size, and must not read as declined.
const sized = resolveRound(claim, noBaseboardRoom, { "room:0:contents:size": "Medium" });
check(
  sized.extraction.rooms[0].contents?.size === "MEDIUM" && sized.extraction.rooms[0].contents?.manipulationDeclined === false,
  `a real size still records normally (got ${JSON.stringify(sized.extraction.rooms[0].contents)})`,
);

/* ── Hardwood: the fixed lists were too narrow ─────────────────────────────────────────────────── */

const hardwoodRoom = extractionWith([
  room("Study", { flooring: [{ ...everyRecordRoom("x").flooring[0], type: "HARDWOOD" }] }),
]);
const hw = (answers) => resolveRound(claim, hardwoodRoom, answers);

const construction = hw({}).display.find((q) => q.id === "room:0:flooring:0:hardwoodConstruction");
check(
  JSON.stringify(construction?.kind.options) === JSON.stringify(["Solid", "Engineered", "Prefinished", "Other"]),
  `construction offers prefinished and other (got ${JSON.stringify(construction?.kind.options)})`,
);
const install = hw({}).display.find((q) => q.id === "room:0:flooring:0:hardwoodInstallation");
check(
  JSON.stringify(install?.kind.options) === JSON.stringify(["Floating", "Glued", "Nailed"]),
  `installation offers nailed (got ${JSON.stringify(install?.kind.options)})`,
);

// Nailed must record as nailed. The old handler was a two-way ternary, so any third option became
// the fallback — a nailed floor would have been recorded as glued.
const nailed = hw({ "room:0:flooring:0:hardwoodInstallation": "Nailed" });
check(
  nailed.extraction.rooms[0].flooring[0].hardwoodInstallation === "NAILED",
  `"Nailed" records as NAILED, not the old fallback (got ${nailed.extraction.rooms[0].flooring[0].hardwoodInstallation})`,
);
const prefinished = hw({ "room:0:flooring:0:hardwoodConstruction": "Prefinished" });
check(
  prefinished.extraction.rooms[0].flooring[0].hardwoodConstruction === "PREFINISHED",
  `"Prefinished" records as PREFINISHED (got ${prefinished.extraction.rooms[0].flooring[0].hardwoodConstruction})`,
);

// "Other" opens a free-text field — and only then, for the same reason every dependent waits.
check(
  !hw({}).display.some((q) => q.id.endsWith("hardwoodConstructionOther")),
  "the free-text field is not offered before Other is chosen",
);
const otherChosen = hw({ "room:0:flooring:0:hardwoodConstruction": "Other" });
const otherQ = otherChosen.display.find((q) => q.id === "room:0:flooring:0:hardwoodConstructionOther");
check(otherQ !== undefined, "choosing Other offers a free-text field");
const typed = hw({ "room:0:flooring:0:hardwoodConstruction": "Other", "room:0:flooring:0:hardwoodConstructionOther": "Reclaimed heart pine" });
check(
  typed.extraction.rooms[0].flooring[0].hardwoodConstructionOther === "Reclaimed heart pine",
  `and what was typed is recorded (got ${JSON.stringify(typed.extraction.rooms[0].flooring[0].hardwoodConstructionOther)})`,
);
/*
  Text typed against Other must not survive a change to a real construction. Checked within ONE round,
  because that is where it can happen: the PM picks Other, types, then changes their mind, and both
  answers are sitting in the same map when the round resolves.
*/
const changedAway = hw({
  "room:0:flooring:0:hardwoodConstruction": "Solid",
  "room:0:flooring:0:hardwoodConstructionOther": "Reclaimed heart pine",
});
check(
  changedAway.extraction.rooms[0].flooring[0].hardwoodConstruction === "SOLID" &&
    changedAway.extraction.rooms[0].flooring[0].hardwoodConstructionOther === null,
  `text typed against Other is discarded when the construction is changed (got ${JSON.stringify(changedAway.extraction.rooms[0].flooring[0].hardwoodConstructionOther)})`,
);


/* ── Answering one room for the whole property ─────────────────────────────────────────────────── */

/*
  A property is very often trimmed at one baseboard height throughout, so answering it room by room
  is typing the same number five times. This is an OFFER: nothing copies unless the PM asks, and
  every copy lands as an ordinary answer they can change afterwards.
*/
check(canApplyToAllRooms("room:0:baseboard:0:heightIn"), "baseboard height can be applied to every room");
check(canApplyToAllRooms("room:2:wall:1:cutHeight"), "so can the flood cut height, which is a job-level decision");
check(!canApplyToAllRooms("room:0:contents:size"), "contents size cannot — it genuinely differs room to room");
check(!canApplyToAllRooms("room:0:flooring:0:hardwoodInstallation"), "and neither can flooring, which varies by room");

const twoRoomRound = resolveRound(claim, twoRooms, {}).display;
const heightIds = twoRoomRound.filter((q) => q.id.endsWith(":heightIn")).map((q) => q.id);
if (heightIds.length > 1) {
  const siblings = siblingQuestionIds(heightIds[0], twoRoomRound);
  check(
    siblings.length === heightIds.length - 1 && !siblings.includes(heightIds[0]),
    `the same question in other rooms is found, excluding itself (got ${JSON.stringify(siblings)})`,
  );
  check(
    siblings.every((id) => id.endsWith(":heightIn")),
    "and only the same question, never a different one that happens to share a room",
  );
}
check(siblingQuestionIds("room:0:contents:size", twoRoomRound).length === 0, "a question that is not uniform offers no siblings");

/* ── Equipment stated for the job, not per room ────────────────────────────────────────────────── */

/*
  Reported: "was drying equipment used in this room? how many air movers? how many dehumidifiers?"
  repeating for every room, for one fact the PM stated once for the whole job. Consolidated into a
  single question per equipment type, with a count against each room.

  Every check below is a condition that must turn it back OFF — the feature is only correct when it
  fires exactly where the transcript genuinely never attributed the equipment.
*/
const unattributed = extractionWith([
  room("Bedroom", { flooring: [everyRecordRoom("x").flooring[0]], equipment: [{ type: "air movers", quantity: null, holeCount: null }] }),
  room("Kitchen", { flooring: [everyRecordRoom("x").flooring[0]], equipment: [] }),
]);
check(equipmentNeedsConsolidating(withDerivedFields(unattributed)), "equipment mentioned with no quantity anywhere consolidates");

// Already attributed: the transcript said how many go where, so this must not touch it.
const attributed = extractionWith([
  room("Bedroom", { flooring: [everyRecordRoom("x").flooring[0]], equipment: [{ type: "air movers", quantity: 3, holeCount: null }] }),
  room("Kitchen", { flooring: [everyRecordRoom("x").flooring[0]], equipment: [] }),
]);
check(!equipmentNeedsConsolidating(withDerivedFields(attributed)), "a stated quantity anywhere means it was attributed — leave it alone");

// Nothing said about equipment at all: the per-room "did you forget?" backstop is a DIFFERENT
// question and must keep firing.
const silent = extractionWith([
  room("Bedroom", { flooring: [everyRecordRoom("x").flooring[0]] }),
  room("Kitchen", { flooring: [everyRecordRoom("x").flooring[0]] }),
]);
check(!equipmentNeedsConsolidating(withDerivedFields(silent)), "a claim that never mentions equipment does not consolidate");

// One room is not a repetition worth collapsing.
const oneRoomOnly = extractionWith([
  room("Bedroom", { flooring: [everyRecordRoom("x").flooring[0]], equipment: [{ type: "air movers", quantity: null, holeCount: null }] }),
]);
check(!equipmentNeedsConsolidating(withDerivedFields(oneRoomOnly)), "a single-room claim keeps its per-room question");

// A moisture map produces a measured per-room recommendation, which beats anything typed here.
const mappedRooms = { bedroom: { equipment: { "air movers": 3 }, floorSquareFeet: null, wallRunFeet: null, ceilingSquareFeet: null, parentRoomKey: null } };
check(!equipmentNeedsConsolidating(withDerivedFields(unattributed), mappedRooms), "a moisture map keeps the pre-filled per-room questions");

/* ── The consolidated question replaces the per-room loop ──────────────────────────────────────── */

const consolidated = resolveRound(claim, unattributed, {}).display;
const consolidatedId = consolidatedEquipmentId("air movers");
const asked = consolidated.find((q) => q.id === consolidatedId);
check(asked !== undefined, `one consolidated question is asked (asked: ${consolidated.map((q) => q.id).join(", ")})`);
check(asked?.roomName === null, "and it belongs to the claim, not to any one room — that is the point");
check(
  (asked?.kind.buckets ?? []).length === 2,
  `with a count against each room that has work (got ${JSON.stringify(asked?.kind.buckets)})`,
);
// The export of this exact question is what showed `0:2,1:2` in a real session.
const askedLog = recordRound(1, [asked], [asked], { [consolidatedId]: "0:2,1:2" })[0].answer;
check(
  askedLog.includes("Bedroom") && askedLog.includes("Kitchen") && !askedLog.includes("0:"),
  `the live consolidated question exports by room name (got ${JSON.stringify(askedLog)})`,
);

check(
  !consolidated.some((q) => /^room:\d+:equipment:/.test(q.id)),
  `and the per-room equipment questions are gone (still asked: ${consolidated.filter((q) => q.id.includes("equipment")).map((q) => q.id).join(", ")})`,
);

// The one answer distributes across every room.
const distributed = resolveRound(claim, unattributed, { [consolidatedId]: "0:4,1:2" });
const distributedRooms = distributed.extraction.rooms;
check(
  distributedRooms[0].equipment.find((e) => e.type === "air movers")?.quantity === 4,
  `the first room gets its share (got ${JSON.stringify(distributedRooms[0].equipment)})`,
);
check(
  distributedRooms[1].equipment.find((e) => e.type === "air movers")?.quantity === 2,
  `and so does a room that had no equipment record at all (got ${JSON.stringify(distributedRooms[1].equipment)})`,
);

// A room given none is recorded as asked, so the per-room backstop does not come straight back.
const someNone = resolveRound(claim, unattributed, { [consolidatedId]: "0:6" });
check(
  someNone.extraction.rooms[1].equipmentAsked === true,
  "a room given none is recorded as asked-and-none, not left to be asked again",
);
check(
  !someNone.questions.some((q) => q.id === "room:1:equipment:used"),
  `and its presence question does not reappear (open: ${someNone.questions.map((q) => q.id).join(", ")})`,
);


/* ── The session log: what was asked, in order, and what came back ─────────────────────────────── */

/*
  Recorded rather than derived, and the reason matters: `answers` is emptied on every Continue and
  the displayed list is rebuilt per round, so a question's wording and its position are gone the
  moment that round is committed. The extraction tree keeps the resulting VALUES, which cannot say
  what was asked, in what words, or in what order.
*/
const logRound = resolveRound(claim, oneRoom, {
  "room:0:ceiling:0:finish": "Texture",
  "room:0:waterExtraction:required": "Yes",
});
const recorded = recordRound(1, logRound.display, logRound.applied, {
  "room:0:ceiling:0:finish": "Texture",
  "room:0:waterExtraction:required": "Yes",
});

check(recorded.length === logRound.display.length, "every question that was shown is recorded, answered or not");
check(
  recorded.map((e) => e.prompt).join("|") === logRound.display.map((q) => q.prompt).join("|"),
  "in the order they were on screen, not regrouped",
);

const finishEntry = recorded.find((e) => e.prompt.includes("Texture or smooth"));
check(finishEntry?.answer === "Texture", `an answered question carries its answer (got ${JSON.stringify(finishEntry?.answer)})`);
check(finishEntry?.applied === true, "and is marked as having reached the claim");
check(
  recorded.some((e) => e.answer === "" && e.applied === false),
  "a question shown but never answered is recorded as unanswered rather than dropped",
);

// The room a question belonged to travels with it; claim-level questions say so.
check(
  recorded.some((e) => e.roomName === "Bedroom"),
  `entries carry their room (rooms seen: ${JSON.stringify([...new Set(recorded.map((e) => e.roomName))])})`,
);

/* ── Answers read as English, not as storage ───────────────────────────────────────────────────── */

/*
  Several kinds submit a machine format the screen never shows. A yes/no button submits the literal
  "yes" whatever its label says, and a tally submits `key:count` — which for the consolidated
  equipment question is keyed by ROOM INDEX, so the raw answer is `0:2,1:2`. A log whose questions
  are in English and whose answers are not defeats the purpose of exporting it.
*/
// Constructed rather than fished out of a fixture, so this cannot silently skip: the equipment
// question's buckets are keyed by ROOM INDEX, which is the case that produced `0:2,1:2` on a real
// export. The same shape with real bucket ids is asserted against the live question further down.
const tally = {
  id: "equipment:allRooms:air movers",
  roomName: null,
  prompt: "How many air movers in each room?",
  kind: { type: "bucketCounts", buckets: [{ key: "0", label: "Kitchen" }, { key: "1", label: "Living Room" }], unit: "air movers" },
};
const tallied = recordRound(1, [tally], [tally], { [tally.id]: "0:2,1:3" })[0].answer;
check(tallied === "Kitchen × 2, Living Room × 3", `a tally exports by room name, not by index (got ${JSON.stringify(tallied)})`);
check(!/\d+:\d+/.test(tallied), "with no trace of the stored key:count format");
check(
  recordRound(1, [tally], [tally], { [tally.id]: "0:2" })[0].answer === "Kitchen × 2",
  "a room left blank is omitted rather than shown as zero",
);
check(recordRound(1, [tally], [tally], { [tally.id]: "" })[0].answer === "", "an untouched tally is 'not answered', not a false 'none'");

// A custom yes/no label is what the PM pressed, so it is what the log has to say.
const labelled = {
  id: "x",
  roomName: null,
  prompt: "Is the baseboard coming off?",
  kind: { type: "yesNo", yesLabel: "Detaching", noLabel: "Staying in place" },
};
check(
  recordRound(1, [labelled], [labelled], { x: "yes" })[0].answer === "Detaching",
  "a yes/no exports the label that was on the button, not the stored \"yes\"",
);
check(
  recordRound(1, [labelled], [labelled], { x: "no" })[0].answer === "Staying in place",
  "and the same for no",
);

const plan = { id: "y", roomName: "Kitchen", prompt: "How many?", kind: { type: "equipmentPlan", suggested: 3, unit: "air movers" } };
check(
  recordRound(1, [plan], [plan], { y: "none" })[0].answer.toLowerCase().includes("no air movers"),
  "declining equipment reads as a decision, not the bare word \"none\"",
);
check(recordRound(1, [plan], [plan], { y: "4" })[0].answer === "4 air movers", "and a count carries its unit");

/* ── The exported text ─────────────────────────────────────────────────────────────────────────── */

const text = formatQuestionLog(claim, recorded);
check(text.includes(claim.jobNumber), `the export names the job (${claim.jobNumber})`);
check(text.includes(claim.customerName), "and the customer, so the file identifies itself");
check(text.includes("Bedroom"), "rooms appear as headings");
check(text.includes("Q: ") && text.includes("A: "), "each entry pairs a question with an answer");
check(text.includes("(not answered)"), "an unanswered question says so rather than showing a blank");

/*
  A room comes back around within one round whenever an answer reveals a follow-up. The export keeps
  it where it happened and marks the heading, rather than merging the two runs into an order nobody
  saw on screen — merging would misreport the very thing this export exists to show.
*/
const revisit = [
  { round: 1, roomName: "Kitchen", prompt: "Flooring?", answer: "Laminate", applied: true },
  { round: 1, roomName: "Living Room", prompt: "Flooring?", answer: "Carpet", applied: true },
  { round: 1, roomName: "Kitchen", prompt: "How much laminate?", answer: "Full", applied: true },
];
const revisitText = formatQuestionLog(claim, revisit);
check(revisitText.includes("Kitchen (continued)"), `a room revisited later in the round is marked (got:
${revisitText})`);
check(
  revisitText.indexOf("Living Room") < revisitText.indexOf("Kitchen (continued)"),
  "and the revisit stays where it happened rather than being merged upward",
);
check(
  (revisitText.match(/^  Kitchen$/gm) ?? []).length === 1,
  "only the first appearance is unmarked",
);

// A question shown, answered, then withdrawn is called out — "I answered that and it did not take"
// is exactly what somebody reports, so the log has to be able to show it.
const withdrawn = recordRound(1, logRound.display, [], { "room:0:ceiling:0:finish": "Texture" });
check(
  formatQuestionLog(claim, withdrawn).includes("[not applied"),
  "an answer that never reached the claim is flagged, not shown as an ordinary answer",
);

// Rounds stay separated, and the in-flight one is labelled as not yet submitted.
const twoRoundText = formatQuestionLog(claim, recorded, recordRound(2, logRound.display, [], {}));
check(twoRoundText.includes("Round 1") && twoRoundText.includes("Round 2"), "rounds are kept apart");
check(twoRoundText.includes("not yet submitted"), "and the round still on screen is marked as such");

check(!hasQuestionLog([]), "an empty log reports as empty, so the export is not offered with nothing in it");
check(hasQuestionLog(recorded), "and a real one does not");
check(formatQuestionLog(claim, []).includes("No questions have been asked yet"), "an empty export still says what it is");

/* ── A floor whose material nobody named ───────────────────────────────────────────────────────── */

/*
  Found by test/pipeline: a transcript saying "flooring's coming up in all three" produced NO
  flooring record in any of the three rooms, and the finished scope had no flooring lines at all —
  the largest line item on most claims, gone, with nothing in the document looking wrong. A record
  could not exist without a named material, so extraction dropped it rather than guess.

  The record can now exist with a null type, which is what lets this be a question instead of a
  silence.
*/
const unnamedFloor = extractionWith([
  room("Hallway", { flooring: [{ ...removalFlooring(), type: null, vinylSubtype: null }], baseboard: [] }),
]);
const unnamedIds = () => nextQuestions(claim, withDerivedFields(unnamedFloor)).map((q) => q.id);
check(unnamedIds().includes("room:0:flooring:0:type"), `a floor with no material is asked what it is (asked: ${unnamedIds().join(", ")})`);

/*
  And nothing that depends on the material is asked before it is known. Baseboard is the one that
  matters: carpet does not disturb it and everything else does, so asking before the material is
  named would put a detach-and-reset line under a carpet that never needed one.
*/
check(
  !unnamedIds().some((id) => id.includes("baseboard")),
  `and the baseboard question waits for it (asked: ${unnamedIds().filter((i) => i.includes("baseboard")).join(", ")})`,
);

// Answering it names the material and unlocks the questions that branch on it.
const namedRound = resolveRound(claim, unnamedFloor, { "room:0:flooring:0:type": "Vinyl" });
check(namedRound.extraction.rooms[0].flooring[0].type === "VINYL", `the answer sets the type (got ${namedRound.extraction.rooms[0].flooring[0].type})`);
check(
  namedRound.display.some((q) => q.id === "room:0:flooring:0:vinylSubtype"),
  "and the vinyl-specific question appears once it is known to be vinyl",
);
check(
  namedRound.display.some((q) => q.id.includes("baseboard")),
  "as does the baseboard question, now that the floor is known not to be carpet",
);

// Carpet is the case the wait exists for.
const carpetNamed = resolveRound(claim, unnamedFloor, { "room:0:flooring:0:type": "Carpet" });
check(
  !carpetNamed.questions.some((q) => q.id.includes("baseboard")),
  `naming it carpet leaves the baseboard alone (still asked: ${carpetNamed.questions.filter((q) => q.id.includes("baseboard")).map((q) => q.id).join(", ")})`,
);

// An unrecognised answer records nothing rather than inventing a material.
check(
  applyAnswer(withDerivedFields(unnamedFloor), "room:0:flooring:0:type", "Linoleum-ish").rooms[0].flooring[0].type === null,
  "an answer that names no known material leaves the type unset, so the question comes back",
);

/* ── A floor nobody said was coming out ───────────────────────────────────────────────────────── */

/*
  Found comparing models on the same dictation: "flooring's coming up in all three" read as three
  floors with no disposition. Nothing keys a removal off a null disposition, so the removal quantity
  was never asked and the scope removed three floors and replaced none of them.
*/
const noPlan = extractionWith([
  room("Hallway", { flooring: [{ ...removalFlooring(), type: "LAMINATE", vinylSubtype: null, disposition: null }], baseboard: [] }),
]);
const noPlanQuestions = nextQuestions(claim, withDerivedFields(noPlan));
const dispositionQ = noPlanQuestions.find((q) => q.id === "room:0:flooring:0:disposition");
check(dispositionQ !== undefined, `a floor with no plan is asked what is happening to it (asked: ${noPlanQuestions.map((q) => q.id).join(", ")})`);
check(
  dispositionQ !== undefined && !dispositionQ.kind.options.includes("Lifted and reinstalled"),
  "and lifting is offered only for carpet",
);
const planned = resolveRound(claim, noPlan, { "room:0:flooring:0:disposition": "Removed and replaced" });
check(planned.extraction.rooms[0].flooring[0].disposition === "REMOVE_AND_DISPOSE", `"Removed and replaced" records a removal (got ${planned.extraction.rooms[0].flooring[0].disposition})`);
check(
  planned.display.some((q) => q.id === "room:0:flooring:0:removalSF"),
  "which then asks how much is coming out",
);
const statedPlan = extractionWith([
  room("Hallway", { flooring: [{ ...removalFlooring(), type: "LAMINATE", vinylSubtype: null }], baseboard: [] }),
]);
check(
  statedPlan.rooms[0].flooring[0].disposition !== null &&
    !nextQuestions(claim, withDerivedFields(statedPlan)).some((q) => q.id === "room:0:flooring:0:disposition"),
  "a floor with a stated plan is never asked for one",
);
check(
  !nextQuestions(
    claim,
    withDerivedFields(extractionWith([room("Hallway", { flooring: [{ ...removalFlooring(), type: null, vinylSubtype: null, disposition: null }], baseboard: [] })])),
  ).some((q) => q.id === "room:0:flooring:0:disposition"),
  "and the plan waits for the material, as lifting depends on it",
);
const carpetNoPlan = extractionWith([
  room("Hallway", { flooring: [{ ...removalFlooring(), type: "CARPET", vinylSubtype: null, disposition: null }], baseboard: [] }),
]);
check(
  nextQuestions(claim, withDerivedFields(carpetNoPlan)).find((q) => q.id === "room:0:flooring:0:disposition")?.kind.options.includes("Lifted and reinstalled") === true,
  "carpet is offered lifting",
);
check(
  applyAnswer(withDerivedFields(noPlan), "room:0:flooring:0:disposition", "Ripped out-ish").rooms[0].flooring[0].disposition === null,
  "an answer that names no known plan leaves it unset, so the question comes back",
);

/* ── How much floor is coming out, for every flooring type ────────────────────────────────────── */

/*
  Reported: a transcript stated "6 by 8 feet" of vinyl plank — a real 48 SF — and the scope rendered
  "small area at the dishwasher". Carpet-lift was the only quantity a flooring record carried, so an
  exact figure the PM had said out loud had nowhere to land and generation used the qualitative
  fallback it reaches for when nothing is known. A number that was given and then dropped is worse
  than one never given: the vague phrase looks like the best anyone knew.
*/
for (const type of ["VINYL", "LAMINATE", "HARDWOOD", "TILE", "CONCRETE", "CARPET"]) {
  const tearOut = extractionWith([
    room("Utility", { flooring: [{ ...removalFlooring(), type, vinylSubtype: type === "VINYL" ? "SHEET" : null }] }),
  ]);
  const asked = nextQuestions(claim, withDerivedFields(tearOut)).find((q) => q.id.endsWith(":removalSF"));
  check(asked !== undefined, `${type} being torn out is asked how much of it there is`);
}

// A floor being lifted and put back is not a removal — its quantity is the carpet-lift pair.
const lifted = extractionWith([
  room("Lounge", { flooring: [{ ...removalFlooring(), type: "CARPET", disposition: "LIFT_AND_REINSTALL" }] }),
]);
check(
  !nextQuestions(claim, withDerivedFields(lifted)).some((q) => q.id.endsWith(":removalSF")),
  "a lift-and-reinstall floor is not asked for a removal area",
);

// Extraction having captured it is the whole point — the question must not re-ask.
const measured = extractionWith([room("Utility", { flooring: [{ ...removalFlooring(), removalSF: 48 }] })]);
check(
  !nextQuestions(claim, withDerivedFields(measured)).some((q) => q.id.endsWith(":removalSF")),
  "a stated area is not asked for again",
);

const vagueButAnswered = extractionWith([room("Utility", { flooring: [{ ...removalFlooring(), removalFraction: "HALF" }] })]);
check(
  !nextQuestions(claim, withDerivedFields(vagueButAnswered)).some((q) => q.id.endsWith(":removalSF")),
  "and neither is one already given as a share of the room",
);

/* ── The answer: a number, a share, or dimensions ─────────────────────────────────────────────── */

const tearOutRoom = extractionWith([room("Utility", { flooring: [removalFlooring()] })]);
const removalId = "room:0:flooring:0:removalSF";
const answered = (answer) => applyAnswer(withDerivedFields(tearOutRoom), removalId, answer).rooms[0].flooring[0];

check(answered("48").removalSF === 48, "an exact number is taken as SF");
check(answered("half").removalFraction === "HALF", "a share of the room is taken as a fraction");

/*
  Dimensions are what a PM standing in the room actually has. Making them multiply is how a typo
  becomes a scope quantity — and the old parser read "6 x 8" as a plain 6, silently scoping an
  eighth of the floor with nothing to show that it had.
*/
for (const [written, expected] of [["6 x 8", 48], ["6 by 8", 48], ["6' x 8'", 48], ["10 X 12", 120], ["6.5 by 8", 52]]) {
  const got = answered(written);
  check(got.removalSF === expected, `"${written}" is read as ${expected} SF (got ${got.removalSF})`);
}
check(answered("6 x 8").removalFraction === null, "and dimensions are a measurement, not a share");

/*
  A wall run has one dimension, so "6 x 8" is not an answer to it. Refusing leaves the question open
  and sends the PM back to it; taking the 6 is the one outcome that puts a wrong number on the scope
  with nothing to show for it.
*/
const linearRoom = extractionWith([room("Utility", { walls: [{ ...everyRecordRoom("x").walls[0], drywallBeingRemoved: true }] })]);
const wallAfter = applyAnswer(withDerivedFields(linearRoom), "room:0:wall:0:cutRunFt", "6 x 8").rooms[0].walls[0];
check(wallAfter.cutRunFt === null, `a linear question refuses dimensions rather than taking the first number (got ${wallAfter.cutRunFt})`);
check(
  applyAnswer(withDerivedFields(linearRoom), "room:0:wall:0:cutRunFt", "31").rooms[0].walls[0].cutRunFt === 31,
  "while a plain linear number still lands",
);

/*
  "Exterior walls" answers the run too (the owner, 2026-11-06): a written scope names the walls, and the PM either
  measures them on the sketch or says so. The question says it can be said, and saying it closes the question.
*/
{
  const cutWall = {
    wallMaterial: "DRYWALL", drywallBeingRemoved: true, insulationAffected: false, insulationType: null,
    insulationRValue: null, floodCutHeightIn: null, cutHeight: "TWO_FOOT", cutRunFt: null, cutRunFraction: null, cutRunWalls: null,
  };
  const runAsked = (tree) => nextQuestions(cutRunClaim, tree, cutRunMap).find((q) => q.id === "room:0:wall:0:cutRunFt");
  const cutRoom = withDerivedFields(extractionWith([room("Spare Bedroom", { walls: [cutWall] })]));
  const asked = runAsked(cutRoom);
  check(asked !== undefined && /Or say "exterior walls"\./.test(asked.prompt), `the run question says "exterior walls" will do (got: ${asked?.prompt})`);
  for (const said of ["exterior walls", "Exterior wall", "the exterior walls", "exterior", "outside walls"]) {
    const w = applyAnswer(cutRoom, "room:0:wall:0:cutRunFt", said).rooms[0].walls[0];
    check(w.cutRunWalls === "EXTERIOR" && w.cutRunFt === null && w.cutRunFraction === null, `"${said}" is the exterior walls (got ${JSON.stringify([w.cutRunWalls, w.cutRunFt])})`);
  }
  const named = applyAnswer(cutRoom, "room:0:wall:0:cutRunFt", "exterior walls");
  check(runAsked(named) === undefined, "and once said, the run is not asked again");
  const measured = applyAnswer(named, "room:0:wall:0:cutRunFt", "24").rooms[0].walls[0];
  check(measured.cutRunFt === 24 && measured.cutRunWalls === null, "a length given after replaces the walls named");
  const interior = applyAnswer(cutRoom, "room:0:wall:0:cutRunFt", "interior walls").rooms[0].walls[0];
  check(!interior.cutRunWalls && interior.cutRunFt === null, "an answer that is neither a length nor the exterior walls leaves the question open");
  // A record saved before the field existed has none at all, and is still asked.
  const { cutRunWalls: _gone, ...oldWall } = cutWall;
  const old = withDerivedFields(extractionWith([room("Spare Bedroom", { walls: [oldWall] })]));
  check(runAsked(old) !== undefined, "a wall record with no cutRunWalls field is still asked its run");
}

/* ── Contents described, but Contents was not one of the phases scoped ────────────────────────── */

/*
  A PM who describes a homeowner's packed basement may be scoping a separate contents assignment, or
  may intend that work to sit inside the emergency and repair line items. Those produce genuinely
  different documents, so neither can be assumed: assuming the first invents an assignment nobody
  ordered, assuming the second quietly drops the work. It is asked once, and the answer recorded.
*/
const contentsAffected = extractionWith([
  room("Rec Room", {
    flooring: [removalFlooring()],
    contents: { size: null, manipulationDeclined: false, affected: true, packOutRequired: null },
  }),
]);
const noContentsPhase = { ...claim, scopePhases: ["EMERGENCY", "REPAIR"] };

const askedAbout = (c, e) => claimInfoQuestions(c, withDerivedFields(e)).map((q) => q.id);
check(
  askedAbout(noContentsPhase, contentsAffected).includes("claim:contentsAssignment"),
  `contents affected with no Contents phase asks how it is being scoped (asked: ${askedAbout(noContentsPhase, contentsAffected).join(", ")})`,
);
check(
  !askedAbout({ ...claim, scopePhases: ["EMERGENCY", "CONTENTS"] }, contentsAffected).includes("claim:contentsAssignment"),
  "and does not ask when Contents was already selected at intake — there is nothing to decide",
);
check(
  !askedAbout(noContentsPhase, oneRoom).includes("claim:contentsAssignment"),
  "nor when no room says contents are affected",
);

// Contents are as affected by a fire as by a burst pipe, so this must survive the water-only filter.
check(
  askedAbout({ ...noContentsPhase, lossType: "FIRE" }, contentsAffected).includes("claim:contentsAssignment"),
  "it is asked on a non-water claim too",
);

/* ── Both answers are decisions, and both close the question ──────────────────────────────────── */

const answerAssignment = (c, text) => applyClaimAnswer(c, withDerivedFields(contentsAffected), "claim:contentsAssignment", text).claim;

const separate = answerAssignment(noContentsPhase, "Separate contents assignment");
check(separate.contentsAssignment === "SEPARATE", `"separate" is recorded (got ${separate.contentsAssignment})`);
check(
  !askedAbout(separate, contentsAffected).includes("claim:contentsAssignment"),
  "and closes the question rather than being asked again every round",
);

const inScope = answerAssignment(noContentsPhase, "Within the Emergency/Repair scope");
check(inScope.contentsAssignment === "IN_SCOPE", `"within the scope" is recorded too (got ${inScope.contentsAssignment})`);
check(
  !askedAbout(inScope, contentsAffected).includes("claim:contentsAssignment"),
  "and closes it as well — a decision, not a refusal to answer",
);

/*
  The point of the whole thing: answering "separate" does NOT stop the claim. Emergency and Repair
  carry on, and what the claim owes is a contents scope — which is what the list shows.
*/
const owing = { ...emptySavedClaimState(), claim: separate, extraction: withDerivedFields(contentsAffected) };
check(contentsOutstanding(owing), "a separate assignment leaves a contents scope outstanding");
check(
  !contentsOutstanding({ ...emptySavedClaimState(), claim: inScope, extraction: withDerivedFields(contentsAffected) }),
  "while in-scope contents owe nothing — the list must not argue with an answer it already has",
);

/* ── A cut has a length whatever height it runs to ────────────────────────────────────────────── */

/*
  Reported from a real claim: a transcript saying "cut drywall at base height" reached the scope as
  "perimeter", with no quantity question and no chance to take the measurement from a completed
  sketch — where a 2' cut on the same claim would have been asked.

  The gate had been written as "only 2' and 4' need a linear-footage basis", which is true of the
  PRIMING multiplier and not of the drywall itself. A base-height cut still removes and replaces a
  real length of wall and is still billed by the foot.
*/
const wallAt = (cutHeight) =>
  extractionWith([
    room("Hall", {
      walls: [{ ...everyRecordRoom("x").walls[0], drywallBeingRemoved: true, cutHeight, insulationAffected: false }],
      baseboardConfirmedAbsent: true,
      equipmentAsked: true,
    }),
  ]);

for (const height of ["BASE", "TWO_FOOT", "FOUR_FOOT", "FULL_WALL"]) {
  const ids = nextQuestions(claim, withDerivedFields(wallAt(height))).map((q) => q.id);
  check(
    ids.includes("room:0:wall:0:cutRunFt"),
    `a ${height} cut is asked how far it runs (asked: ${ids.filter((i) => i.includes("wall")).join(", ") || "nothing about the wall"})`,
  );
}

/*
  And it is a sketch-measurable question for every height, which is the other half of the report —
  the PM wanted to take the figure from the plan they had already drawn.
*/
check(sketchMeasureFor("room:0:wall:0:cutRunFt") === "wallRun", "the cut-run question can be answered from the sketch");

// Answering still records a real number, whatever the height.
const baseAnswered = applyAnswer(withDerivedFields(wallAt("BASE")), "room:0:wall:0:cutRunFt", "31").rooms[0].walls[0];
check(baseAnswered.cutRunFt === 31, `a base-height run records its length (got ${baseAnswered.cutRunFt})`);

/* ── A pack-out is a different job from moving things around ─────────────────────────────────── */

/*
  "Manipulate contents – Large" is a line item a size band can carry. A pack-out is an inventory,
  boxes, a truck, storage and a pack-back, and none of that is derivable from a band — so a pack-out
  means the contents scoping tool is NEEDED, not merely available.

  The case that matters most is the awkward one: the PM says the work sits within Emergency and
  Repair, AND it is a pack-out. That says where the bill goes, not that anybody has worked out what
  the job is, so the scope is still owed.
*/
const packedOut = extractionWith([
  room("Rec Room", {
    flooring: [removalFlooring()],
    contents: { size: null, manipulationDeclined: false, affected: true, packOutRequired: true },
  }),
]);
const onSiteOnly = extractionWith([
  room("Rec Room", {
    flooring: [removalFlooring()],
    contents: { size: null, manipulationDeclined: false, affected: true, packOutRequired: false },
  }),
]);

check(contentsScopingNeeded(noContentsPhase, withDerivedFields(packedOut)), "a pack-out needs the contents scoping tool");
check(
  !contentsScopingNeeded(noContentsPhase, withDerivedFields(onSiteOnly)),
  "moving things around on site does not — that is what the size question already captures",
);
check(
  contentsScopingNeeded({ ...noContentsPhase, contentsAssignment: "SEPARATE" }, withDerivedFields(onSiteOnly)),
  "and a separate assignment needs it regardless of how the contents move",
);

// The prompt says pack-out when it is one, so the PM is not asked to remember what they dictated.
const packPrompt = claimInfoQuestions(noContentsPhase, withDerivedFields(packedOut)).find((q) => q.id === "claim:contentsAssignment")?.prompt ?? "";
check(/packed out/i.test(packPrompt), `the assignment question names the pack-out (got: ${packPrompt})`);

/*
  A pack-out that extraction did not also mark as "affected".

  Not hypothetical: a live extraction of "we're doing a full pack-out, boxing it all up and putting
  it in storage" returned packOutRequired true and affected FALSE. The two fields come from different
  passes and nothing makes one imply the other, so a question gated on `affected` alone never fired
  for the very claims that most obviously need a contents assignment.
*/
const packOutNotFlaggedAffected = extractionWith([
  room("Basement", {
    flooring: [removalFlooring()],
    contents: { size: null, manipulationDeclined: false, affected: false, packOutRequired: true },
  }),
]);
check(
  claimInfoQuestions(noContentsPhase, withDerivedFields(packOutNotFlaggedAffected)).some((q) => q.id === "claim:contentsAssignment"),
  "a pack-out is asked about even when extraction did not separately flag contents as affected",
);

/* ── In scope, and still owed ─────────────────────────────────────────────────────────────────── */

const inScopePackOut = { ...noContentsPhase, contentsAssignment: "IN_SCOPE" };
check(
  contentsOutstanding({ ...emptySavedClaimState(), claim: inScopePackOut, extraction: withDerivedFields(packedOut) }),
  "a pack-out billed to Emergency/Repair is STILL owed a contents scope — where the bill goes is not what the job is",
);
check(
  !contentsOutstanding({ ...emptySavedClaimState(), claim: inScopePackOut, extraction: withDerivedFields(onSiteOnly) }),
  "while on-site manipulation billed the same way owes nothing",
);

/* ── Now, or later ────────────────────────────────────────────────────────────────────────────── */

/*
  Asked only once the tool is known to be needed, and deliberately not alongside the assignment
  question — the answer to this depends on that one, and offering both at once offers a scoping
  choice to somebody about to say the contents belong to another assignment entirely.
*/
const timingAsked = (c, e) => claimInfoQuestions(c, withDerivedFields(e)).map((q) => q.id).includes("claim:contentsScopeTiming");
check(timingAsked(noContentsPhase, packedOut), "a pack-out is asked whether to scope it now or later");
check(!timingAsked(noContentsPhase, onSiteOnly), "an on-site-only claim is not asked at all");
check(
  !timingAsked({ ...noContentsPhase, scopePhases: ["EMERGENCY", "CONTENTS"] }, packedOut),
  "and neither is a claim already routed through the contents step",
);

const now = applyClaimAnswer(noContentsPhase, withDerivedFields(packedOut), "claim:contentsScopeTiming", "Scope the contents now").claim;
check(now.contentsScopeTiming === "NOW", `"now" is recorded (got ${now.contentsScopeTiming})`);
const later = applyClaimAnswer(noContentsPhase, withDerivedFields(packedOut), "claim:contentsScopeTiming", "Leave it for later").claim;
check(later.contentsScopeTiming === "LATER", `"later" is recorded too (got ${later.contentsScopeTiming})`);
check(!timingAsked(now, packedOut) && !timingAsked(later, packedOut), "and either answer closes the question");

// "Later" still owes the scope — that is the entire point of recording it.
check(
  contentsOutstanding({ ...emptySavedClaimState(), claim: later, extraction: withDerivedFields(packedOut) }),
  "answering later leaves the claim owing a contents scope",
);

/* ── "Not applicable" is an answer; "not answered" is a gap ───────────────────────────────────── */

/*
  Reported: setting category and class to N/A left Continue disabled, so the claim could not be
  started at all.

  Both meanings shared `null`. That made the N/A button appear pre-selected on a blank form — since
  a fresh claim also has null — and pressing it changed nothing, because the completeness gate reads
  null as "nobody has answered". A PM saying the IICRC scale does not apply to their job has told us
  something; refusing to accept it is refusing a fact about their own claim.
*/
const intake = (over) => ({
  ...emptyClaimInfo(),
  customerName: "Vasquez",
  jobNumber: "J-9",
  insurer: "SGI Canada",
  lossType: "WATER",
  scopeOnly: true,
  scopePhases: ["EMERGENCY"],
  ...over,
});

check(
  !isClaimIdentityComplete(intake({ waterCategory: null, waterClass: null })),
  "a water claim with nothing said about category or class cannot continue",
);
check(
  isClaimIdentityComplete(intake({ waterCategory: WATER_NOT_APPLICABLE, waterClass: WATER_NOT_APPLICABLE })),
  "but one where both are explicitly N/A can — that is an answer, not a blank",
);
check(
  isClaimIdentityComplete(intake({ waterCategory: 3, waterClass: WATER_NOT_APPLICABLE })),
  "and so can a mix of a real category and an N/A class",
);
check(
  !isClaimIdentityComplete(intake({ waterCategory: WATER_NOT_APPLICABLE, waterClass: null })),
  "while an N/A category with an unanswered class still cannot — one answer is not two",
);

/*
  N/A must never print as the number backing it. A "0" on an insurer's document is not a category
  anybody chose, and it is the kind of wrong that reads as a real value.
*/
check(waterScaleLabel(WATER_NOT_APPLICABLE) === "N/A", "N/A renders as N/A, never as the sentinel number");
check(waterScaleLabel(3) === "3", "a real category renders as itself");
check(waterScaleLabel(null) === "", "and an unanswered one renders blank — NOT as N/A, which would assert something nobody said");

const naHeader = buildScopeDocumentHeaderLines(intake({ waterCategory: WATER_NOT_APPLICABLE, waterClass: WATER_NOT_APPLICABLE }));
check(
  naHeader.some((l) => l === "Category of loss: N/A"),
  `the scope document header says N/A (got ${JSON.stringify(naHeader)})`,
);
check(!naHeader.some((l) => /: 0$/.test(l)), "and never prints a bare 0");

// The elapsed-time escalation asks a PM to reconsider a category. There is nothing to reconsider
// when they have said the scale does not apply.
check(
  claimInfoQuestions(intake({ waterCategory: WATER_NOT_APPLICABLE, dateOfLoss: "2026-01-01", dateTimeInspected: "2026-03-01T09:00" }), withDerivedFields(oneRoom)).length === 0,
  "the category-escalation question does not fire on a claim whose category is N/A",
);

/* ── The search index and the search query describe the same thing ────────────────────────────── */

/*
  These are two copies of one expression, in two languages, and they only work together if they match
  character for character. When they drift the search still WORKS — it just stops using the trigram
  index and quietly becomes a sequential scan over every claim in the organization. Nothing fails,
  nothing logs, and nobody notices until there are enough claims for it to be slow.
*/
{
  const repo = readFileSync(join(root, "lib", "claimsRepo.ts"), "utf8");
  const sql = readFileSync(join(root, "supabase", "migrations", "0005_claim_list_columns.sql"), "utf8");

  const fromRepo = /const SEARCH_EXPRESSION =\s*"([^"]+)"/.exec(repo)?.[1];
  const fromSql = /using gin \(\((.+?)\) gin_trgm_ops\)/.exec(sql)?.[1];
  check(fromRepo !== undefined, "the repo still declares SEARCH_EXPRESSION in the shape this reads");
  check(fromSql !== undefined, "and 0005 still declares the trigram index in the shape this reads");

  const normalise = (x) => (x ?? "").replace(/\s+/g, " ").trim();
  check(
    normalise(fromRepo) === normalise(fromSql),
    ["the search query and its index are the same expression.",
     `           query: ${normalise(fromRepo)}`,
     `           index: ${normalise(fromSql)}`].join("\n"),
  );
}

/* ── Where a claim actually is, as opposed to which screen was last open ──────────────────────── */

/*
  `step` is not a status. It records the screen the PM last had open, so a claim they opened,
  glanced at and left sits at "intake" however complete it is, and one they scrolled back through
  reads as less finished than it is. A list sorted on that is sorted by browsing history.
*/
const savedWith = (over) => ({ ...emptySavedClaimState(), ...over });

check(claimStatus(savedWith({})) === "intake", "an empty claim is intake");
check(claimStatus(savedWith({ transcript: "water everywhere" })) === "transcript", "a transcript with no extraction is transcript");

// A claim mid-gap-check, and the same claim once its questions are answered. The engine decides,
// not the step — so the list can never disagree with what the screen would show.
const midCheck = savedWith({ extraction: withDerivedFields(oneRoom), claim: { ...claim, scopePhases: ["EMERGENCY"] } });
check(claimStatus(midCheck) === "gap_check", `an extraction with open questions is gap_check (got ${claimStatus(midCheck)})`);

const statusRound = resolveRound(claim, oneRoom, {});
check(
  claimStatus(savedWith({ extraction: statusRound.extraction, claim })) !== "ready" || statusRound.questions.length === 0,
  "and only becomes ready when the engine says nothing is open",
);

check(
  claimStatus(savedWith({ extraction: withDerivedFields(oneRoom), documents: { scopeDocument: "x" } })) === "documents",
  "generated documents outrank anything earlier",
);
check(
  claimStatus(savedWith({ extraction: withDerivedFields(oneRoom), documents: { scopeDocument: "x" }, workOrders: [{ trade: "MITIGATION_DEMO", text: "y" }] })) === "work_orders",
  "and work orders outrank documents",
);

// The status must be reachable in the order the list sorts by, or sorting groups things wrongly.
check(
  CLAIM_STATUS_ORDER.indexOf("gap_check") < CLAIM_STATUS_ORDER.indexOf("documents"),
  "the sort order runs from least to most complete",
);
check(
  CLAIM_STATUS_ORDER.indexOf("contents_pending") < CLAIM_STATUS_ORDER.indexOf("ready"),
  "and contents-pending sorts BEFORE ready — it is outstanding work, not a finished claim",
);

/*
  claimStatus itself must return it, not merely have a rule that could.

  Checked because the first version of these tests exercised `contentsOutstanding` on its own and
  the ordering constant on its own, and deleting the branch that joins them broke nothing — a gap
  that would have shipped a status no claim could ever have.

  Built by answering the whole gap-check first, because contents is deliberately reported only once
  the questions are done: a PM mid-questions is doing the more immediate work.
*/
{
  const contentsScoped = { ...claim, scopePhases: ["EMERGENCY", "CONTENTS"] };
  let round = resolveRound(contentsScoped, oneRoom, {});
  const allAnswers = {};
  for (let pass = 0; pass < 12 && round.questions.length > 0; pass += 1) {
    for (const q of round.questions) allAnswers[q.id] = answerFor(q, () => undefined);
    round = resolveRound(contentsScoped, oneRoom, allAnswers);
  }
  check(round.questions.length === 0, `the fixture's gap-check can be finished (still open: ${round.questions.length})`);

  const done = savedWith({ claim: round.claim, extraction: round.extraction });
  check(claimStatus(done) === "contents_pending", `a finished gap-check with contents outstanding reports contents_pending (got ${claimStatus(done)})`);

  // And a claim still mid-questions reports the questions, not the contents.
  const midway = savedWith({ claim: contentsScoped, extraction: withDerivedFields(oneRoom) });
  check(claimStatus(midway) === "gap_check", `while one mid-questions reports gap_check (got ${claimStatus(midway)})`);
}

/* ── Contents still outstanding ───────────────────────────────────────────────────────────────── */

/*
  A claim can have every gap-check question answered and still be waiting on the one thing nobody
  has done. "Ready to generate" would hide exactly that, which is why this outranks it.
*/
const contentsClaim = { ...claim, scopePhases: ["EMERGENCY", "CONTENTS"] };
check(
  contentsOutstanding(savedWith({ claim: contentsClaim })),
  "a claim scoping Contents with nothing entered is outstanding",
);
check(
  !contentsOutstanding(savedWith({ claim })),
  "a claim that never scoped Contents is not",
);
check(
  !contentsOutstanding(savedWith({ claim: contentsClaim, contentsTM: { ...emptySavedClaimState().contentsTM, packOutHours: "6" } })),
  "and neither is one where hours have been entered",
);
/*
  A blank bric-a-brac room is not evidence of anything: the form seeds one so there is a row to type
  into, so `rooms.length` is 1 on a claim nobody has opened. Both halves are checked because the
  first version of this rule tested the count and reported every fresh claim as done.
*/
const blankBric = emptySavedClaimState().bricABrac;
check(
  contentsOutstanding(savedWith({ claim: contentsClaim, bricABrac: blankBric })),
  "an untouched bric-a-brac form is still outstanding, despite having a row in it",
);
check(
  !contentsOutstanding(
    savedWith({
      claim: contentsClaim,
      bricABrac: { ...blankBric, rooms: blankBric.rooms.map((r) => ({ ...r, roomName: "Rec Room" })) },
    }),
  ),
  "and it is done once a room has actually been filled in",
);

/* ── Reopening a claim lands where the work is ────────────────────────────────────────────────── */

/*
  Two steps describe a request that was in flight, and that request died with the tab. Reopening
  into either shows a spinner nothing will ever resolve, so each falls back to the screen its
  request was launched from.
*/
check(resumeStep(savedWith({ step: "extracting" })) === "transcript", "a claim saved mid-extraction reopens on the transcript");
check(resumeStep(savedWith({ step: "generating" })) === "ready", "and one saved mid-generation reopens ready to generate");
check(
  resumeStep(savedWith({ step: "results", documents: null })) === "ready",
  "a results step with no documents reopens ready, rather than on an empty results screen",
);
check(
  resumeStep(savedWith({ step: "results", documents: { scopeDocument: "x" } })) === "results",
  "but a real finished claim reopens on its documents",
);
for (const step of ["intake", "transcript", "questions", "ready", "contents", "remediation", "dgig"]) {
  check(resumeStep(savedWith({ step })) === step, `an ordinary step reopens where it was (${step})`);
}

/* ── Each feature is written at its own checkpoints, not only on a timer ──────────────────────── */

/*
  The autosave writes after every change, which is what makes a claim resumable at all. What it does
  not give is a guarantee at any particular MOMENT: it is time-based, so a gap-check round committed
  a second before a lost connection or a flat battery is a round that was never written. The pagehide
  flush covers a tab being closed; it does not cover the machine stopping.

  So every flow has an explicit checkpoint at the point its own work is complete. Checked by reading
  the page rather than by trusting a list, because the failure is invisible: nothing errors, the work
  is simply gone when the PM comes back.
*/
{
  const pageSource = readFileSync(join(root, "app", "(app)", "claim", "page.tsx"), "utf8");

  // The mechanism itself: a counter, and an effect that writes when it moves.
  check(/const \[saveCheckpoint, setSaveCheckpoint\]/.test(pageSource), "the page has a save checkpoint counter");
  check(
    /useEffect\(\(\) => \{[\s\S]{0,400}?persistence\.saveNow\(\)/.test(pageSource),
    "and an effect that writes immediately when it moves",
  );

  /*
    Deferred through a counter rather than calling saveNow() from the handlers, and that is
    load-bearing: saveNow reads the state through a ref updated during render, so an inline call from
    an event handler saves the state from BEFORE the change that prompted it — reliably persisting
    the round before the one just committed.
  */
  const handlerCalls = [...pageSource.matchAll(/persistence\.saveNow\(\)/g)].length;
  check(handlerCalls === 1, `saveNow is called from exactly one place, the effect (found ${handlerCalls})`);

  // One checkpoint per flow the rollout actually covers.
  const checkpoints = [...pageSource.matchAll(/checkpoint\(\);/g)].length;
  check(checkpoints >= 6, `every flow has a checkpoint of its own (found ${checkpoints})`);

  const after = (marker, within = 700) => {
    const i = pageSource.indexOf(marker);
    return i !== -1 && pageSource.slice(i, i + within).includes("checkpoint();");
  };
  check(after('setStep(isDGIG(claim.insurer) ? "dgig" : "transcript");'), "intake is written when it is finished");
  check(after('if (round.questions.length === 0) setStep("ready");'), "and every committed gap-check round, not only the last");
  /*
    Anchored on the generator, not on `setEditingWorkOrders({})` — that line also appears inside
    reset(), which comes first in the file, so the looser marker checked the wrong function and
    reported a missing checkpoint that was actually there. A guard that can match the wrong site is
    worse than none: it fails for the wrong reason and gets edited until it passes.
  */
  check(after("function handleGenerateWorkOrders() {", 1200), "work orders are written when they are generated");
  // The sketch's own close handler, not the one inside reset() — matched by the onClose that
  // precedes it, since `setShowSketch(false)` alone appears in both.
  check(after("onClose={() => {"), "the sketch is written when the drawing session ends");
  check(after("function handleRemediationContinue() {"), "and the asbestos intake when it is complete");
}

/* ── Every piece of claim state is saved, or documented as not saved ──────────────────────────── */

/*
  Losing a PM's work is silent. A field the page holds but never saves reads as blank when they come
  back to it, with nothing to say it was ever filled in — and the same is true of a field that is
  saved but never applied on load. Neither shows up in review, so it is checked here, the same way
  reset() is.
*/
{
  const pageSource = readFileSync(join(root, "app", "(app)", "claim", "page.tsx"), "utf8");
  const claimStateSource = readFileSync(join(root, "lib", "claimState.ts"), "utf8");

  const saved = savedKeys(claimStateSource);
  const skipped = notPersisted(claimStateSource);
  const applied = appliedSetters(pageSource);
  check(saved !== null, "lib/claimState.ts still declares SAVED_CLAIM_KEYS in the shape this reads");
  check(skipped !== null, "and NOT_PERSISTED");
  check(applied !== null, "and the page still has an applyLoadedClaim this can read");

  if (saved && skipped && applied) {
    const declared = declaredState(pageSource).map((s) => s.name);
    const accountedFor = new Set([...saved, ...skipped]);
    const unaccounted = declared.filter((n) => !accountedFor.has(n));
    check(
      unaccounted.length === 0,
      ["every piece of claim state is either saved or documented as deliberately not saved.",
       "         Neither, in lib/claimState.ts:",
       ...unaccounted.map((n) => `           ${n}`)].join("\n"),
    );

    // Saved but never applied: written to the database, then thrown away when the claim is opened.
    const setterFor = (key) => `set${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    const neverApplied = saved.filter((k) => !applied.includes(setterFor(k)));
    check(
      neverApplied.length === 0,
      ["every saved field is applied when a claim is loaded.",
       "         Saved but never restored:",
       ...neverApplied.map((k) => `           ${k} (expected ${setterFor(k)})`)].join("\n"),
    );

    // And the reverse: a setter called on load for something that is never saved would restore a
    // field to whatever the last claim left in it.
    const appliedButUnsaved = applied.filter((setter) => !saved.some((k) => setterFor(k) === setter));
    check(
      appliedButUnsaved.length === 0,
      `applyLoadedClaim only restores fields that are actually saved (stray: ${appliedButUnsaved.join(", ")})`,
    );

    // A claim opened from another device must not be able to overwrite a different one: Start Over
    // has to release the row as well as clear the screen.
    check(
      /persistence\.forget\(\)/.test(pageSource),
      "reset() releases the saved claim, so Start Over cannot overwrite the claim that was open",
    );
  }
}

/* ── The offer must not move the page when it appears ─────────────────────────────────────────── */

/*
  Reported: the input "kept moving position while the PM was actively trying to click into or type in
  it". The cause was the apply-to-all offer, which rendered only once its question was answered — so
  answering grew that card and pushed everything below it down, measured at 25.8px on a 1280px
  viewport, right as the PM moved to the next field. It is worst exactly where this offer applies,
  because those are the questions answered in a run down the page.

  The fix reserves the row whether or not the offer is showing. This guards the shape of that fix:
  the button must sit inside a container that is rendered unconditionally alongside it, so the only
  thing the answer changes is what is IN the row, never whether the row is there.
*/
{
  const field = readFileSync(join(root, "components", "QuestionField.tsx"), "utf8");
  const rowIndex = field.indexOf("apply-to-all-row");
  const buttonIndex = field.indexOf('className="apply-to-all"');
  check(rowIndex !== -1, "the apply-to-all offer has a reserving row");
  check(
    rowIndex !== -1 && buttonIndex > rowIndex,
    "and the button is rendered inside it, not in place of it",
  );
  // The answered-check must gate the BUTTON, never the row — gating the row is the original bug.
  const answeredGate = field.indexOf("isQuestionAnswered(question, rawValue)", rowIndex - 400);
  check(
    answeredGate > rowIndex,
    "the answered check gates the button, not the row that holds its space",
  );
}

/* ── Fixtures carry every field the real records do ───────────────────────────────────────────── */

/*
  Every fixture below is a hand-written literal, so a field added to a domain type is simply absent
  from them — and `undefined` is not `null`, so a question gated on `field === null` stops firing in
  the tests while firing normally in the app. That is not a small gap: it silently disables the
  extractable-fields audit for the new field, which is the one check meant to catch it.

  It has already happened once. `flooring.removalSF` was added, asked in the app, and walked past the
  audit untouched until the fixtures were updated by hand. The shapes come from the real wire mapping
  (TypeScript rejects a missing field there), so this is what makes that self-correcting.
*/
/* ── Shoe mold: the combination the action enum could not hold ──────────────────────────────────

  `action` had base-only, shoe-only and detach. "Both the baseboard and the shoe mold, replacing
  both" therefore produced a record identical to a room with no shoe mold at all, and the shoe was
  dropped from the scope in silence — a separate line with its own linear footage, never priced.
*/
const bbActionQ = (record) =>
  nextQuestions(claim, withDerivedFields(extractionWith([everyRecordRoomWith({ baseboard: [record] })])))
    .filter((q) => q.id.includes(":baseboard:"));

const openBb = { material: null, heightIn: null, wallRunFt: null, action: null, disposition: null, shoeMold: null, phase: null, phaseUncertain: false, mdfProfile: null };
const bbOptions = bbActionQ(openBb).find((q) => q.id.endsWith(":action"))?.kind.options ?? [];
check(
  bbOptions.includes("Removed and replaced, with the shoe mold"),
  `the combination is one of the offered outcomes (got ${JSON.stringify(bbOptions)})`,
);
/*
  The exact set, not a count. A count told me the number had changed and nothing about whether the
  right outcome had been added — and each of these is one a PM would otherwise have to squeeze into
  the nearest wrong verb.
*/
check(
  JSON.stringify(bbOptions) === JSON.stringify([
    "Detached and reset on repairs",
    "Removed and replaced",
    "Removed and replaced, with the shoe mold",
    "Shoe mold removed and replaced",
    "Already installed — final coat only",
  ]),
  `every baseboard outcome is offered, in order (got ${JSON.stringify(bbOptions)})`,
);

const bbExtractionOpen = extractionWith([everyRecordRoomWith({ baseboard: [openBb] })]);
const withShoeAnswer = applyAnswer(bbExtractionOpen, "room:0:baseboard:0:action", "Removed and replaced, with the shoe mold");
check(withShoeAnswer.rooms[0]?.baseboard[0]?.action === "REMOVE_AND_REPLACE", "answering it still sets the baseboard's own action");
check(withShoeAnswer.rooms[0]?.baseboard[0]?.shoeMold === true, "and records that the shoe comes with it");

const withoutShoeAnswer = applyAnswer(bbExtractionOpen, "room:0:baseboard:0:action", "Removed and replaced");
check(
  withoutShoeAnswer.rooms[0]?.baseboard[0]?.shoeMold === false,
  "while the plain answer settles it the other way — so the follow-up does not then ask what was just chosen",
);
check(
  bbActionQ(withoutShoeAnswer.rooms[0].baseboard[0]).every((q) => !q.id.endsWith(":shoeMold")),
  "which is what stops a PM being asked about shoe mold immediately after saying there is none",
);

/*
  The follow-up exists for the case that produced the report: extraction was confident about the
  action from the transcript, so the question above never fired, and nobody ever asked about the
  shoe.
*/
const fromExtraction = { ...openBb, action: "REMOVE_AND_REPLACE", disposition: "REMOVE_AND_DISPOSE", material: "MDF", mdfProfile: "FLAT", heightIn: 4 };
const shoeFollowUp = bbActionQ(fromExtraction).filter((q) => q.id.endsWith(":shoeMold"));
check(shoeFollowUp.length === 1, `an action set by extraction still gets asked about the shoe (got ${shoeFollowUp.length})`);

const shoeAnswered = applyAnswer(
  extractionWith([everyRecordRoomWith({ baseboard: [fromExtraction] })]),
  "room:0:baseboard:0:shoeMold",
  "Yes",
);
check(shoeAnswered.rooms[0]?.baseboard[0]?.shoeMold === true, "answering the follow-up records it");
check(
  bbActionQ(shoeAnswered.rooms[0].baseboard[0]).every((q) => !q.id.endsWith(":shoeMold")),
  "and it is not asked again — the termination rule every question here obeys",
);

check(
  bbActionQ({ ...openBb, action: "SHOE_MOLD_ONLY" }).every((q) => !q.id.endsWith(":shoeMold")),
  "a shoe-mold-only job is never asked whether the shoe comes too — the shoe IS the job",
);

/* ── Injecti-dry: the holes are the follow-up ───────────────────────────────────────────────────

  It is ordinary drying equipment that arrives with a small demolition attached. The equipment gets
  named in the transcript; the hole count almost never does, so it is asked — and only for the one
  type it means anything for.
*/
const equipQs = (equipment) =>
  nextQuestions(claim, withDerivedFields(extractionWith([everyRecordRoomWith({ equipment, equipmentAsked: true })])))
    .filter((q) => q.id.includes(":equipment:"));

const injQ = equipQs([{ type: "injecti-dry units", quantity: 1, holeCount: null }]).filter((q) => q.id.endsWith(":holeCount"));
check(injQ.length === 1, `injecti-dry is asked how many holes (got ${injQ.length})`);
check((injQ[0]?.prompt ?? "").toLowerCase().includes("holes"), `and the prompt says so (got "${injQ[0]?.prompt}")`);

check(
  equipQs([{ type: "air movers", quantity: 3, holeCount: null }]).filter((q) => q.id.endsWith(":holeCount")).length === 0,
  "an air mover is not — it drills nothing, and a question with one possible answer is one nobody reads",
);
check(
  equipQs([{ type: "injecti-dry units", quantity: 1, holeCount: 12 }]).filter((q) => q.id.endsWith(":holeCount")).length === 0,
  "nor is it asked once the count is known",
);

const holesAnswered = applyAnswer(
  extractionWith([everyRecordRoomWith({ equipment: [{ type: "injecti-dry units", quantity: 1, holeCount: null }], equipmentAsked: true })]),
  "room:0:equipment:0:holeCount",
  "12",
);
check(holesAnswered.rooms[0]?.equipment[0]?.holeCount === 12, "answering records the count");
check(
  equipQs(holesAnswered.rooms[0].equipment).filter((q) => q.id.endsWith(":holeCount")).length === 0,
  "which is what stops it being asked again",
);

/* ── Blinds and cabinet hardware ────────────────────────────────────────────────────────────────

  Both reached no field at all until now. One question each, and only when the direction is open —
  no standing "are there blinds?", for the same reason there is no standing casing question: most
  windows have something on them and almost none of it is in scope.
*/
const fittingQs = (overrides) =>
  nextQuestions(claim, withDerivedFields(extractionWith([everyRecordRoomWith(overrides)])));

const blindQ = fittingQs({ windowCoverings: [{ type: "BLIND", location: "front window", action: null }] })
  .filter((q) => q.id.includes(":windowCovering:"));
check(blindQ.length === 1, `one question for a covering with no direction (got ${blindQ.length})`);
check(
  (blindQ[0]?.prompt ?? "").includes("blind") && (blindQ[0]?.prompt ?? "").includes("front window"),
  `naming the covering and its window (got "${blindQ[0]?.prompt}")`,
);
check(
  fittingQs({ windowCoverings: [{ type: "BLIND", location: "x", action: "RESET_ONLY" }] })
    .filter((q) => q.id.includes(":windowCovering:")).length === 0,
  "and nothing once it is settled",
);
check(
  fittingQs({}).filter((q) => q.id.includes(":windowCovering:") || q.id.includes(":cabinetHardware:")).length === 0,
  "a room with neither is asked about neither — there is no standing question for either",
);

const blindAnswered = applyAnswer(
  extractionWith([everyRecordRoomWith({ windowCoverings: [{ type: "BLIND", location: "front window", action: null }] })]),
  "room:0:windowCovering:0:action",
  "Already off — reset only",
);
check(blindAnswered.rooms[0]?.windowCoverings[0]?.action === "RESET_ONLY", "answering records the direction");

const hwQ = fittingQs({ cabinetHardware: [{ location: "base run", action: null }] }).filter((q) => q.id.includes(":cabinetHardware:"));
check(hwQ.length === 1, `and hardware gets its own (got ${hwQ.length})`);
const hwAnswered = applyAnswer(
  extractionWith([everyRecordRoomWith({ cabinetHardware: [{ location: "base run", action: null }] })]),
  "room:0:cabinetHardware:0:action",
  "Detached and reset",
);
check(hwAnswered.rooms[0]?.cabinetHardware[0]?.action === "DETACH_AND_RESET", "which is recorded the same way");

/* ── A door's style is asked separately from what it is made of ─────────────────────────────────

  One enum held both, so whichever answer got picked erased the other — and it was the pocket that
  lost: "pocket door, water got into the wall cavity where it slides" came back as an ordinary
  hollow-core pre-hung door, with everything that makes it a bigger job flattened away.
*/
const doorRec = (overrides = {}) => ({
  location: "closet", action: "REMOVE_AND_REPLACE", slabOnly: null,
  doorType: null, doorStyle: null, unitType: null, saveHardware: null, ...overrides,
});
const doorTree = (record) => extractionWith([everyRecordRoomWith({ doors: [record] })]);
const doorQs = (record) =>
  nextQuestions(claim, withDerivedFields(doorTree(record))).filter((q) => q.id.includes(":door:"));

const bothAsked = doorQs(doorRec()).map((q) => q.id.split(":").pop());
check(bothAsked.includes("doorType") && bothAsked.includes("doorStyle"), `core and style are both asked (got ${JSON.stringify(bothAsked)})`);
check(
  doorQs(doorRec({ doorType: "HOLLOW_CORE" })).some((q) => q.id.endsWith(":doorStyle")),
  "and knowing the core does not settle the style — a pocket door is hollow core too",
);
check(
  !doorQs(doorRec({ doorStyle: "POCKET" })).some((q) => q.id.endsWith(":doorStyle")),
  "nor is it asked once it is known",
);

const asPocket = applyAnswer(doorTree(doorRec()), "room:0:door:0:doorStyle", "Pocket");
check(asPocket.rooms[0]?.doors[0]?.doorStyle === "POCKET", "answering records the style");
check(
  asPocket.rooms[0]?.doors[0]?.doorType === null,
  "and leaves the core alone — the two facts no longer compete for one field",
);

/*
  An answer that matches nothing leaves the field NULL rather than settling on SWING. A door quietly
  recorded as an ordinary swing is the exact failure this field exists to stop, and it is invisible;
  a null is asked again in seconds.
*/
const junkStyle = applyAnswer(doorTree(doorRec()), "room:0:door:0:doorStyle", "Sliding barn thing");
check(junkStyle.rooms[0]?.doors[0]?.doorStyle === null, "an unrecognised answer never becomes a swing door");
check(
  doorQs(junkStyle.rooms[0].doors[0]).some((q) => q.id.endsWith(":doorStyle")),
  "so it gets asked again rather than passing silently",
);

check(
  doorQs(doorRec({ doorStyle: "POCKET" })).find((q) => q.id.endsWith(":unitType"))?.prompt.includes("pocket"),
  "and a pocket door's unit question names the pocket — it is what decides whether the wall opens",
);

/* ── A bifold has no pre-hung frame ─────────────────────────────────────────────────────────────

  "There's a bifold closet door right there ... that whole unit's coming out" reached the scope as
  "bifold, pre-hung unit". The data was right — PRE_HUNG means the whole unit — and the words were
  wrong: a pre-hung frame is a swing-door thing, a bifold's whole unit is its panels and their
  track, and a pre-hung unit prices as the heavier item. So the question is worded for the door,
  and "Pre-hung" is only offered where a pre-hung frame exists.
*/
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const unitQ = (style) => doorQs(doorRec({ doorStyle: style, doorType: "HOLLOW_CORE" })).find((q) => q.id.endsWith(":unitType"));

check(same(unitQ("BIFOLD")?.kind.options, ["Whole unit", "Panels only"]), `a bifold is offered its whole unit or its panels, never "Pre-hung" (got ${JSON.stringify(unitQ("BIFOLD")?.kind.options)})`);
check(/track/.test(unitQ("BIFOLD")?.prompt ?? "") && /panels/.test(unitQ("BIFOLD")?.prompt ?? ""), `and the prompt names the track and the panels (got "${unitQ("BIFOLD")?.prompt}")`);
check(same(unitQ("BYPASS")?.kind.options, ["Whole unit", "Panels only"]), "a bypass door is on a track too");
check(same(unitQ("POCKET")?.kind.options, ["Whole unit", "Slab only"]), `a pocket door has a slab and a frame in the wall, but no pre-hung frame (got ${JSON.stringify(unitQ("POCKET")?.kind.options)})`);
check(same(unitQ("SWING")?.kind.options, ["Pre-hung", "Slab only"]), "a swing door is where the word belongs");
check(same(unitQ(null)?.kind.options, ["Pre-hung", "Slab only"]), "and a door whose style nobody stated is asked as a swing door — the commonest kind");

const bifoldTree = doorTree(doorRec({ doorStyle: "BIFOLD", doorType: "HOLLOW_CORE" }));
check(applyAnswer(bifoldTree, "room:0:door:0:unitType", "Whole unit").rooms[0]?.doors[0]?.unitType === "PRE_HUNG", `"Whole unit" records the same value a swing door's "Pre-hung" does — one fact, two labels (got ${applyAnswer(bifoldTree, "room:0:door:0:unitType", "Whole unit").rooms[0]?.doors[0]?.unitType})`);
check(applyAnswer(bifoldTree, "room:0:door:0:unitType", "Panels only").rooms[0]?.doors[0]?.unitType === "SLAB_ONLY", `and "Panels only" is the leaf alone (got ${applyAnswer(bifoldTree, "room:0:door:0:unitType", "Panels only").rooms[0]?.doors[0]?.unitType})`);
check(applyAnswer(doorTree(doorRec({ doorStyle: "SWING", doorType: "HOLLOW_CORE" })), "room:0:door:0:unitType", "Pre-hung").rooms[0]?.doors[0]?.unitType === "PRE_HUNG", "a swing door answered Pre-hung still lands on PRE_HUNG");
check(
  doorQs(applyAnswer(bifoldTree, "room:0:door:0:unitType", "Whole unit").rooms[0].doors[0]).every((q) => !q.id.endsWith(":unitType")),
  "and once answered it is not asked again",
);

/* ── Repair-visit verbs ─────────────────────────────────────────────────────────────────────────

  A follow-up visit whose whole job is putting things back had to be described with removal verbs,
  so the scope billed work that had already been done: a detach for appliances that had been sitting
  out for weeks, and no answerable option at all for "baseboard and shoe both need their final coat".
*/
const repairClaim = { ...claim, scopePhases: ["REPAIR"] };
const applianceRoom = (record) => extractionWith([everyRecordRoomWith({ appliances: [record] })]);
const applianceQs = (record, forClaim = repairClaim) =>
  nextQuestions(forClaim, withDerivedFields(applianceRoom(record))).filter((q) => q.id.includes(":appliance:"));

check(applianceQs({ type: "FRIDGE", action: null }).length === 1, "a repair visit asks whether the fridge is already out");
check(
  applianceQs({ type: "FRIDGE", action: null }, claim).length === 0,
  "and a claim that still has mitigation ahead of it does NOT — there the answer is obvious on every appliance of every claim",
);
check(applianceQs({ type: "FRIDGE", action: "RESET_ONLY" }).length === 0, "nor is it asked once the transcript already said");

const applianceAnswered = applyAnswer(applianceRoom({ type: "FRIDGE", action: null }), "room:0:appliance:0:action", "Already out — reset only");
check(applianceAnswered.rooms[0]?.appliances[0]?.action === "RESET_ONLY", "answering records that it only needs putting back");
check(
  applianceQs(applianceAnswered.rooms[0].appliances[0]).length === 0,
  "which is what stops it being asked again",
);
const applianceStill = applyAnswer(applianceRoom({ type: "FRIDGE", action: null }), "room:0:appliance:0:action", "Still in place — detach and reset");
check(applianceStill.rooms[0]?.appliances[0]?.action === "DETACH_AND_RESET", "and the other answer records the ordinary job");

check(
  bbOptions.includes("In place — final coat only") === false && bbOptions.length === 5,
  "the baseboard list is its own — trim's finish wording does not leak into it",
);

const finishOnlyApplied = applyAnswer(bbExtractionOpen, "room:0:baseboard:0:action", "Already installed — final coat only");
/*
  The ANSWERED path, not just the extracted one. Settling the shoe here was what made "baseboard and
  shoe both need their final coat" unsayable, so answering must leave it open for the follow-up.
*/
check(
  bbActionQ(finishOnlyApplied.rooms[0].baseboard[0]).some((q) => q.id.endsWith(":shoeMold")),
  "answering final-coat-only still leaves the shoe open to be asked about",
);
check(finishOnlyApplied.rooms[0]?.baseboard[0]?.action === "FINISH_ONLY", "a baseboard that only needs its final coat can say so");
check(
  finishOnlyApplied.rooms[0]?.baseboard[0]?.disposition === null,
  "with no disposition — nothing is being taken away, so there is nothing to dispose of",
);
/*
  The case that matters is a FINISH_ONLY record straight from EXTRACTION, where shoeMold is still
  null. Falling through to the ordinary block would ask whether the shoe mold is coming off with
  this baseboard — of a baseboard that is not coming off at all.

  (Checking that no HEIGHT is asked proved nothing: height is gated on REMOVE_AND_REPLACE, so it was
  never going to fire here either way.)
*/
const finishFromExtraction = { ...openBb, action: "FINISH_ONLY", material: "MDF", mdfProfile: "FLAT" };
/*
  It IS asked about the shoe, but in the finishing sense — "does the shoe mold need its final coat
  too?" rather than "is it coming off with it?". This assertion used to say the opposite, and the
  auditor caught what that cost: "baseboard and shoe both need their final coat" produced one line,
  because settling the shoe as false was the only way a finish-only record could exist.
*/
const finishShoeQ = bbActionQ(finishFromExtraction).filter((q) => q.id.endsWith(":shoeMold"));
check(finishShoeQ.length === 1, `a finish-only baseboard is asked about its shoe (got ${finishShoeQ.length})`);
check(
  (finishShoeQ[0]?.prompt ?? "").includes("final coat"),
  `and asked in the finishing sense, not the removal one (got "${finishShoeQ[0]?.prompt}")`,
);
check(
  !(finishShoeQ[0]?.prompt ?? "").includes("coming off"),
  "which matters: nothing is coming off a baseboard that is already on the wall",
);
check(
  bbActionQ(finishFromExtraction).every((q) => !q.id.endsWith(":heightIn")),
  "and no height either — that describes a replacement, and there is not one",
);

const trimResetQ = nextQuestions(
  repairClaim,
  withDerivedFields(extractionWith([everyRecordRoomWith({ trim: [{ kind: "WINDOW_CASING", location: "front window", action: null }] })])),
).filter((q) => q.id.includes(":trim:"));
check(
  (trimResetQ[0]?.kind.options ?? []).includes("Already off — reset only"),
  `trim can say the same (got ${JSON.stringify(trimResetQ[0]?.kind.options)})`,
);
check(
  (trimResetQ[0]?.kind.options ?? []).includes("In place — final coat only"),
  `and trim alone can say it only needs its coat (got ${JSON.stringify(trimResetQ[0]?.kind.options)})`,
);
const trimFinished = applyAnswer(
  extractionWith([everyRecordRoomWith({ trim: [{ kind: "WINDOW_RETURN", location: "x", action: null }] })]),
  "room:0:trim:0:action",
  "In place — final coat only",
);
check(trimFinished.rooms[0]?.trim[0]?.action === "FINISH_ONLY", "and answering records it");

/*
  A blind does not get a final coat, so it is not offered one. An option list carrying a nonsense
  answer is how an option list stops being read.
*/
const blindOptions = fittingQs({ windowCoverings: [{ type: "BLIND", location: "x", action: null }] })
  .filter((q) => q.id.includes(":windowCovering:"))[0]?.kind.options ?? [];
check(
  !blindOptions.includes("In place — final coat only") && blindOptions.length === 3,
  `a blind is offered three outcomes, none of them a coat of paint (got ${JSON.stringify(blindOptions)})`,
);
const trimReset = applyAnswer(
  extractionWith([everyRecordRoomWith({ trim: [{ kind: "WINDOW_CASING", location: "front window", action: null }] })]),
  "room:0:trim:0:action",
  "Already off — reset only",
);
check(trimReset.rooms[0]?.trim[0]?.action === "RESET_ONLY", "and answering records it");

/* ── Trim: one question, and only when it is open ───────────────────────────────────────────────

  Trim reaches the tree because the PM mentioned it, so the only thing left open is which way it
  goes. Deliberately no "is there casing here?" question: every opening in every room has casing, so
  a standing one would fire on every claim and be answered "yes, and not part of this job" nearly
  every time — which is how a question stops being read.
*/
const trimRoom = (trim) => everyRecordRoomWith({ trim });
function everyRecordRoomWith(overrides) {
  return { ...everyRecordRoom("Hall"), ...overrides };
}

const openTrim = extractionWith([trimRoom([{ kind: "WINDOW_SILL", location: "front window", action: null }])]);
const trimAsked = nextQuestions(claim, withDerivedFields(openTrim)).filter((q) => q.id.includes(":trim:"));
check(trimAsked.length === 1, `one question for a trim record with no action (got ${trimAsked.length})`);
check(
  (trimAsked[0]?.prompt ?? "").includes("window sill") && (trimAsked[0]?.prompt ?? "").includes("front window"),
  `the prompt names the piece and where it is (got "${trimAsked[0]?.prompt}")`,
);

const settledTrim = extractionWith([trimRoom([{ kind: "WINDOW_SILL", location: "front window", action: "REMOVE_AND_REPLACE" }])]);
check(
  nextQuestions(claim, withDerivedFields(settledTrim)).filter((q) => q.id.includes(":trim:")).length === 0,
  "and nothing is asked once the transcript already said which way it goes",
);

// Falls back to the id the question WOULD have, so a regression that stops it being asked reports
// a failed count rather than crashing the suite and hiding everything after it.
const trimId = trimAsked[0]?.id ?? "room:0:trim:0:action";
const answeredTrim = applyAnswer(openTrim, trimId, "Detached and reset");
check(
  answeredTrim.rooms[0]?.trim[0]?.action === "DETACH_AND_RESET",
  `answering sets the action on the record (got ${answeredTrim.rooms[0]?.trim[0]?.action})`,
);
check(
  nextQuestions(claim, withDerivedFields(answeredTrim)).filter((q) => q.id.includes(":trim:")).length === 0,
  "which is what stops it being asked again — the termination rule every question here obeys",
);

const trimReplaced = applyAnswer(openTrim, trimId, "Removed and replaced");
check(trimReplaced.rooms[0]?.trim[0]?.action === "REMOVE_AND_REPLACE", "and the other answer sets the other action");

check(
  nextQuestions(claim, withDerivedFields(extractionWith([trimRoom([])]))).filter((q) => q.id.includes(":trim:")).length === 0,
  "a room with no trim is never asked about trim — there is no standing question",
);

const canonical = canonicalRecordShapes();
const missingFrom = (actual, expected) => Object.keys(expected).filter((k) => !(k in actual));

for (const [label, record, shape] of [
  ["everyRecordRoom flooring", everyRecordRoom("x").flooring[0], canonical.flooring],
  ["removalFlooring", removalFlooring(), canonical.flooring],
  ["everyRecordRoom baseboard", everyRecordRoom("x").baseboard[0], canonical.baseboard],
]) {
  const missing = missingFrom(record, shape);
  check(
    missing.length === 0,
    `${label} fixture carries every field the real record does (missing: ${missing.join(", ")})`,
  );
}

/* ── The subfloor: the layer under the floor, asked about only when there is one ─────────────────

  "Floor's on a sleeper subfloor system over the slab, wood sleepers are wet, those need to come out
  along with the vinyl on top" reached the tree as vinyl flooring and nothing else. The sleepers —
  the framing the floor stands on, and much the bigger half of that job — had nowhere to land, so
  the scope described peeling vinyl off a slab that is actually two inches further down.

  Deliberately no standing "is there a subfloor?": every floor has one and almost none are in scope.
  The record exists because the PM said so, and what is left open is which kind and which way it goes.
*/
const subQs = (subfloor) =>
  nextQuestions(claim, withDerivedFields(extractionWith([everyRecordRoomWith({ subfloor })])))
    .filter((q) => q.id.includes(":subfloor:"));

const openSub = subQs([{ type: null, disposition: null, removalSF: null }]);
check(openSub.some((q) => q.id.endsWith(":type")), `an unnamed subfloor is asked what it is (got ${openSub.map((q) => q.id).join(", ") || "nothing"})`);
check(openSub.some((q) => q.id.endsWith(":disposition")), "and which way it goes");
check(
  !openSub.some((q) => q.id.endsWith(":removalSF")),
  "but not yet how much comes out — an area for a floor nobody has said is leaving is a number about nothing",
);

const outSub = subQs([{ type: "SLEEPER_SYSTEM", disposition: "REMOVE_AND_REPLACE", removalSF: null }]);
check(
  outSub.length === 1 && outSub[0].id.endsWith(":removalSF"),
  `once it is coming out the area is the one thing still open (got ${outSub.map((q) => q.id).join(", ") || "nothing"})`,
);
check(
  subQs([{ type: "SLEEPER_SYSTEM", disposition: "DRY_IN_PLACE", removalSF: null }]).length === 0,
  "a subfloor being dried in place is asked nothing further — there is no removal to size",
);
check(subQs([]).length === 0, "and a room whose PM never mentioned one is asked nothing at all");

const subApplied = (id, answer) =>
  applyAnswer(extractionWith([everyRecordRoomWith({ subfloor: [{ type: null, disposition: null, removalSF: null }] })]), id, answer)
    .rooms[0].subfloor[0];

check(subApplied("room:0:subfloor:0:type", "Sleeper system over slab").type === "SLEEPER_SYSTEM", "answering records the kind");
check(
  subApplied("room:0:subfloor:0:type", "Plywood or OSB").type === "PLYWOOD_OSB",
  "and each kind lands on its own value — sleepers and sheet goods are not the same demolition",
);
check(
  subApplied("room:0:subfloor:0:type", "Sleepers, I think").type === null,
  "an answer matching no option leaves the kind open, rather than guessing OTHER — which would read as something the PM said",
);
check(subApplied("room:0:subfloor:0:disposition", "Dried in place").disposition === "DRY_IN_PLACE", "drying in place is recorded as such");
check(
  subApplied("room:0:subfloor:0:disposition", "Coming out and being replaced").disposition === "REMOVE_AND_REPLACE",
  "and so is coming out",
);
check(
  subApplied("room:0:subfloor:0:removalSF", "6 x 8").removalSF === 48,
  `dimensions are read as an area here like everywhere else (got ${subApplied("room:0:subfloor:0:removalSF", "6 x 8").removalSF})`,
);
check(
  subQs([{ type: "SLEEPER_SYSTEM", disposition: "REMOVE_AND_REPLACE", removalSF: 48 }]).length === 0,
  "and a fully answered subfloor is asked nothing again",
);

/* ── Shoring: the labour of holding up whatever stays ────────────────────────────────────────────

  "The cabinet's coming out but the countertop and sink are staying put, so that section needs
  shoring" is a real line of labour — temporary posts in, posts out — and it reached no field. The
  scope read as a plain cabinet removal, which is the shape of miss nobody re-checks: the removal is
  there, so the line looks complete.
*/
const cabQs = (room) => nextQuestions(claim, withDerivedFields(extractionWith([room]))).filter((q) => q.id.includes(":cabinetry:"));
const cabinet = (overrides = {}) => ({ location: "Base run", action: "REMOVE_AND_REPLACE", extent: "Lowers", grade: "Standard", shoringRequired: null, ...overrides });

const shoringAsked = cabQs(everyRecordRoomWith({ cabinetry: [cabinet()] }));
check(
  shoringAsked.length === 1 && shoringAsked[0].id.endsWith(":shoringRequired"),
  `a cabinet with everything else settled is asked about shoring (got ${shoringAsked.map((q) => q.id).join(", ") || "nothing"})`,
);
check(shoringAsked[0]?.kind?.type === "yesNo", `and it is a yes/no (got ${shoringAsked[0]?.kind?.type})`);
check(
  cabQs(everyRecordRoomWith({ cabinetry: [cabinet({ shoringRequired: false })] })).length === 0,
  "answered no, it is not asked again — a false is an answer, not an absence",
);

const shoringId = shoringAsked[0]?.id ?? "room:0:cabinetry:0:shoringRequired";
const openShoring = extractionWith([everyRecordRoomWith({ cabinetry: [cabinet()] })]);
check(applyAnswer(openShoring, shoringId, "Yes").rooms[0].cabinetry[0].shoringRequired === true, "answering yes records it");
check(applyAnswer(openShoring, shoringId, "No").rooms[0].cabinetry[0].shoringRequired === false, "and no records the no, rather than leaving it open");

/*
  No grade question (2026-10-30, the owner: an estimator doesn't pick it on site). A cabinet coming
  out and going back with no grade said is asked its extent and shoring, never a grade — and a grade
  answered on a claim saved before this still lands.
*/
const noGrade = cabQs(everyRecordRoomWith({ cabinetry: [cabinet({ extent: null, grade: null })] }));
check(
  noGrade.length > 0 && !noGrade.some((q) => q.id.endsWith(":grade") || /grade/i.test(q.prompt)),
  `a replaced cabinet with no grade is not asked one (got ${noGrade.map((q) => q.id).join(", ") || "nothing"})`,
);
check(
  applyAnswer(extractionWith([everyRecordRoomWith({ cabinetry: [cabinet({ grade: null })] })]), "room:0:cabinetry:0:grade", "Premium").rooms[0].cabinetry[0].grade === "PREMIUM",
  "a grade answered before the question was dropped still applies",
);

/*
  Held back while the vanity option is still on the table: answering "it's a vanity" moves the
  record out of cabinetry altogether, so anything asked alongside is a question about a record that
  may be about to stop existing.
*/
const vanityRoom = { ...everyRecordRoom("Bathroom"), cabinetry: [cabinet({ extent: null, grade: null })] };
check(
  !cabQs(vanityRoom).some((q) => q.id.endsWith(":shoringRequired")),
  `no shoring question while the vanity offer is open (got ${cabQs(vanityRoom).map((q) => q.id).join(", ") || "nothing"})`,
);
check(
  cabQs({ ...vanityRoom, cabinetry: [cabinet({ extent: "Lowers", grade: null })] }).some((q) => q.id.endsWith(":shoringRequired")),
  "and it comes back the round after the extent is settled — a bathroom cabinet needs shoring as much as any other",
);

/* ── Unscoped work: always asked, and the answer is where it goes ─────────────────────────────────

  An item extraction had no field for is one a person must see before it reaches a document. So the
  question is not "is this right?" but "where does it go?" — and "Not part of this job" is a
  decision that stays in the tree as DROPPED, not a deletion, so the question log can answer "why is
  that not on the scope?".
*/
const unscopedQs = (unscoped) =>
  nextQuestions(claim, withDerivedFields(extractionWith([everyRecordRoomWith({ unscoped })]))).filter((q) => q.id.includes(":unscoped:"));
const outlets = { description: "replace two outlets on the wet wall", disposition: null };

const askedUnscoped = unscopedQs([outlets]);
check(askedUnscoped.length === 1 && askedUnscoped[0].id === "room:0:unscoped:0:disposition", `an undecided item is asked exactly once (got ${askedUnscoped.map((q) => q.id).join(", ") || "nothing"})`);
check(askedUnscoped[0]?.prompt.includes("replace two outlets on the wet wall"), `and the prompt quotes the PM's words, since they are all the PM has to go on (got "${askedUnscoped[0]?.prompt}")`);
check(same(askedUnscoped[0]?.kind.options, ["Emergency", "Repair", "Both phases", "Not part of this job"]), `four ways to place it, the last being a decision to leave it out (got ${JSON.stringify(askedUnscoped[0]?.kind.options)})`);
for (const disposition of ["EMERGENCY", "REPAIR", "BOTH", "DROPPED"]) {
  check(unscopedQs([{ ...outlets, disposition }]).every((q) => !q.id.endsWith(":disposition")), `once placed as ${disposition} it is not asked again — a dropped item included`);
}
for (const disposition of ["EMERGENCY", "REPAIR", "DROPPED"]) {
  check(unscopedQs([{ ...outlets, disposition }]).length === 0, `placed as ${disposition}, nothing more is asked — its one set of words is enough`);
}
check(unscopedQs([outlets, { description: "sand the stair treads", disposition: null }]).length === 2, "each item gets its own question");
check(unscopedQs([]).length === 0, "and a room where everything had a field is asked nothing");

const unscopedTree = extractionWith([everyRecordRoomWith({ unscoped: [outlets] })]);
const placed = (answer) => applyAnswer(unscopedTree, "room:0:unscoped:0:disposition", answer).rooms[0]?.unscoped[0];
check(placed("Emergency")?.disposition === "EMERGENCY", "Emergency places it there");
check(placed("Repair")?.disposition === "REPAIR", "Repair places it there");
check(placed("Both phases")?.disposition === "BOTH", "both phases is its own value, since the documents render it twice");
check(placed("Not part of this job")?.disposition === "DROPPED", "and leaving it out records DROPPED rather than deleting the item");
check(placed("Not part of this job")?.description === outlets.description, "with the words still there to be read later");
check(placed("somewhere else")?.disposition === null, "an unrecognised answer leaves it open, so it is asked again rather than landing in a phase nobody chose");

/*
  Both phases needs words for each. Extraction hears one piece of work, nearly always the removal —
  "Remove swollen toe kicks at the sink base and the dishwasher" was printed under Repair too, the
  same toe kicks coming out twice and nothing going back (owner, 2026-11-09). The PM types the Repair
  side into a blank box; nothing suggests it, so the line is theirs.
*/
{
  const toeKicks = { description: "remove swollen toe kicks at the sink base and the dishwasher", disposition: "BOTH" };
  const asked = unscopedQs([toeKicks]);
  check(
    asked.length === 1 && asked[0].id === "room:0:unscoped:0:repairDescription",
    `placed in both phases, the Repair wording is asked, once (got ${asked.map((q) => q.id).join(", ") || "nothing"})`,
  );
  check(asked[0]?.kind.type === "text" && asked[0]?.defaultValue === undefined, `as a blank text box with nothing pre-filled (got ${JSON.stringify(asked[0]?.kind)}, default ${JSON.stringify(asked[0]?.defaultValue)})`);
  check(
    asked[0]?.prompt.includes(toeKicks.description) && asked[0]?.prompt.includes("On the Repair side, what is the work?"),
    `quoting the item so the PM knows which one (got "${asked[0]?.prompt}")`,
  );
  check(isRepairOnlyQuestion("room:0:unscoped:0:repairDescription"), "a Repair-only question, so an Emergency-only visit is not asked it");
  check(!canApplyToAllRooms("room:0:unscoped:0:repairDescription"), "and never offered for every room — it is one item's words");

  // Straight from "Both phases" to the wording, the way the PM meets it.
  const fromChoice = nextQuestions(claim, withDerivedFields(applyAnswer(unscopedTree, "room:0:unscoped:0:disposition", "Both phases"))).filter((q) => q.id.includes(":unscoped:"));
  check(same(fromChoice.map((q) => q.id), ["room:0:unscoped:0:repairDescription"]), `answering "Both phases" brings the wording question next (got ${fromChoice.map((q) => q.id).join(", ") || "nothing"})`);

  const bothTree = extractionWith([everyRecordRoomWith({ unscoped: [toeKicks] })]);
  const worded = (answer) => applyAnswer(bothTree, "room:0:unscoped:0:repairDescription", answer).rooms[0]?.unscoped[0];
  const typed = "Install new prefinished toe kicks at the sink base and dishwasher";
  check(worded(`  ${typed} `)?.repairDescription === typed, `the answer is kept as typed, only its ends trimmed (got ${JSON.stringify(worded(`  ${typed} `)?.repairDescription)})`);
  check(worded(typed)?.description === toeKicks.description && worded(typed)?.disposition === "BOTH", "and the item's own words and phase are untouched");
  check(worded("   ")?.repairDescription === null, "a blank answer leaves it open");
  check(
    unscopedQs([{ ...toeKicks, repairDescription: null }]).length === 1 && unscopedQs([{ ...toeKicks, repairDescription: typed }]).length === 0,
    "so it is asked until there are words, and not again after",
  );
}

/* ── Nothing is asked that extraction could already know ───────────────────────────────────────── */

/*
  Reported three times before the pattern was visible: hardwood installation asked after the PM said
  "glued", insulation-affected asked after they said it was, light fixtures asked while a fixture the
  PM described sat in the generated scope document.

  One cause. Gap-check sees ONLY the extraction tree; document generation is also handed the
  transcript. A fact with no home in the tree is therefore invisible to the questions and visible to
  the document — which is exactly how a PM ends up being asked about something the finished scope
  already states.

  So every question is checked against `extractable.mjs`: either extraction can fill the field, or
  somebody wrote down why it cannot. An unlisted field fails, which turns the next instance of this
  into a failing test rather than another round of testing.
*/
/*
  Flooring branches on type, so a carpet-only fixture never reaches the hardwood or vinyl questions —
  and those are where one of the three reported cases actually lived. The audit is only ever as good
  as the shapes it walks, so every flooring type gets a record here.
*/
const allFlooringTypes = extractionWith([
  room("Flooring Sampler", {
    flooring: [
      { ...everyRecordRoom("x").flooring[0], type: "HARDWOOD" },
      { ...everyRecordRoom("x").flooring[0], type: "VINYL" },
      { ...everyRecordRoom("x").flooring[0], type: "LAMINATE" },
      { ...everyRecordRoom("x").flooring[0], type: "TILE" },
      { ...everyRecordRoom("x").flooring[0], type: "CONCRETE" },
    ],
  }),
]);

/*
  A room whose contents are affected, which none of the other fixtures has.

  Without it the contents-assignment question never fires during this walk and the audit below cannot
  see it — the same coverage gap that let `flooring.removalSF` be added, asked in the app, and walk
  straight past this check untouched.
*/
const affectedContents = extractionWith([
  room("Rec Room", {
    flooring: [removalFlooring()],
    contents: { size: null, manipulationDeclined: false, affected: true, packOutRequired: null },
  }),
]);

const everyQuestionId = new Set();
for (const roomSet of [oneRoom, twoRooms, allFlooringTypes, affectedContents]) {
  const explore = (claimInfo, extraction, depth) => {
    if (depth > 12) return;
    const questions = nextQuestions(claimInfo, withDerivedFields(extraction));
    if (questions.length === 0) return;
    let c = claimInfo;
    let e = withDerivedFields(extraction);
    for (const q of questions) {
      everyQuestionId.add(q.id);
      const answer = answerFor(q, () => undefined);
      if (isClaimInfoQuestion(q.id)) {
        const r = applyClaimAnswer(c, e, q.id, answer);
        c = r.claim;
        e = r.extraction;
      } else {
        e = applyAnswer(e, q.id, answer);
      }
    }
    explore(c, withDerivedFields(e), depth + 1);
  };
  explore(claim, roomSet, 0);
}

const unaccounted = [...everyQuestionId]
  .map((id) => ({ id, key: fieldKeyFor(id) }))
  .filter(({ key }) => !EXTRACTABLE.has(key) && !DELIBERATELY_ASKED.has(key));

check(
  unaccounted.length === 0,
  [
    "every question's field is either extractable or documented as deliberately asked.",
    "         Unaccounted for — decide whether extraction should capture these,",
    "         then list them in test/gapcheck/extractable.mjs:",
    ...unaccounted.map(({ id, key }) => `           ${key}  (from ${id})`),
  ].join("\n"),
);

// The tables must describe reality, not an aspiration: a field claimed extractable that no question
// ever gates on is fine, but one claimed BOTH extractable and deliberately-asked is a contradiction.
const contradictions = [...DELIBERATELY_ASKED.keys()].filter((k) => EXTRACTABLE.has(k));
check(contradictions.length === 0, `no field is listed as both extractable and deliberately asked (got ${contradictions.join(", ")})`);


/* ── Answers survive a second read of the walkthrough ──────────────────────────────────────────── */

checkCarryOver({ mod, check, claim, room, extractionWith, runToCompletion });

/* ── The same claim asks the same questions, live or reloaded ─────────────────────────────────── */

checkSameRound({ mod, check, claim });
const roundRewrites = checkNoEffectRewritesRound(join(root, "app", "(app)", "claim", "page.tsx"));
check(
  roundRewrites.length === 0,
  [
    "no effect on the claim page writes what the follow-up round is built from.",
    "         Opening a claim would run it and a claim being worked on would not, so a reload asks different questions:",
    ...roundRewrites.map((r) => `           ${r}`),
  ].join("\n"),
);

/* ── Starting a new claim leaves nothing of the old one ────────────────────────────────────────── */

/*
  Reported: a deleted sketch's room kept appearing in gap-check and then in the finished documents.
  Nothing in this app persists — claim state is only ever in the page's hooks — so the single way
  that happens is `reset()` forgetting one of them. See `resetRule.mjs`.
*/
const missedByReset = checkResetClearsEveryState(join(root, "app", "(app)", "claim", "page.tsx"));
check(
  missedByReset.length === 0,
  [
    "reset() clears every piece of claim state.",
    "         These survive a reset and would carry into the next claim:",
    ...missedByReset.map((m) => `           ${m}`),
  ].join("\n"),
);

/* ── No number answer goes below zero ──────────────────────────────────────────────────────────── */

/*
  Owner, 2026-11-10: the arrows on the floor-register count went negative. Every number the engine
  asks for is a count or a size, so a negative is not an answer: the box stops at zero, Continue
  treats one as unanswered, and applyAnswer refuses one so it never reaches the tree.
*/
{
  const q = (type, extra = {}) => ({ id: "room:0:x", roomName: "Kitchen", prompt: "?", kind: { type, ...extra } });
  const whole = q("wholeNumber");
  check(!isQuestionAnswered(whole, "-1"), "a negative whole number is not an answer");
  check(isQuestionAnswered(whole, "0") && isQuestionAnswered(whole, "3"), "zero and up are");
  check(!isQuestionAnswered(whole, "2.5"), "and a fraction still is not a whole number");
  const dec = q("decimal");
  check(!isQuestionAnswered(dec, "-0.5") && isQuestionAnswered(dec, "0") && isQuestionAnswered(dec, "12.5"), "a negative decimal is not an answer; zero and up are");
  const plan = q("equipmentPlan", { suggested: 2, unit: "air movers" });
  check(!isQuestionAnswered(plan, "-2") && isQuestionAnswered(plan, "none") && isQuestionAnswered(plan, "3"), "an equipment plan is \"none\" or a count, never a negative one");

  const field = readFileSync(join(root, "components", "QuestionField.tsx"), "utf8");
  const box = (kind) => field.slice(field.indexOf(`kind.type === "${kind}" && (`), field.indexOf("/>", field.indexOf(`kind.type === "${kind}" && (`)));
  check(box("wholeNumber").includes("min={0}") && box("decimal").includes("min={0}"), "and the whole-number and decimal boxes stop at zero");

  const tree = withDerivedFields(extractionWith([room("Kitchen", { flooring: [{ ...canonicalRecordShapes().flooring, type: "LAMINATE", disposition: "REMOVE_AND_DISPOSE", phase: "BOTH", phaseUncertain: false }] })]));
  const registers = (answer) => withDerivedFields(applyAnswer(tree, "room:0:floorRegistersDetached", answer)).rooms[0].floorRegistersDetached;
  check(registers("-1") === null, `a negative register count is refused, so the question stays open (got ${registers("-1")})`);
  check(registers("0") === 0 && registers("2") === 2, "zero and up are recorded");
  check(nextQuestions(claim, withDerivedFields(applyAnswer(tree, "room:0:floorRegistersDetached", "-1"))).some((x) => x.id === "room:0:floorRegistersDetached"), "and it is asked again");
  const removal = (answer) => withDerivedFields(applyAnswer(tree, "room:0:flooring:0:removalSF", answer)).rooms[0].flooring[0];
  check(removal("-50").removalSF === null && removal("-50").removalFraction === null, `a negative area is refused too (got ${JSON.stringify([removal("-50").removalSF, removal("-50").removalFraction])})`);
  check(removal("50").removalSF === 50, "while a real one is kept");
}

/* ── Cabinets coming out ask what happens to the countertop ───────────────────────────────────── */

/*
  Owner, 2026-11-10: "detach and reset the lower cabinets", no countertop mentioned. The shoring
  question was answered No — so the top came off with them — and nothing followed: no countertop in
  the scope, no material asked. Now a room with cabinets under a top and no countertop recorded asks
  once what happens to it, and "comes off" (detach & reset or remove & replace, asked every time)
  creates the countertop record, whose material question follows like any other countertop's.
*/
{
  const cab = (o = {}) => ({ location: "lower cabinets", action: "DETACH_AND_RESET", extent: "LOWERS", grade: null, shoringRequired: null, ...o });
  const kitchenWith = (o) => withDerivedFields(extractionWith([room("Kitchen", o)]));
  const qs = (tree) => nextQuestions(claim, tree).filter((q) => /:(cabinetry|countertop)[:]/.test(q.id));
  const ids = (tree) => qs(tree).map((q) => q.id).join(", ");

  const lowers = kitchenWith({ cabinetry: [cab()] });
  const asked = qs(lowers);
  check(asked.length === 1 && asked[0].id === "room:0:countertop:withCabinets", `lower cabinets with no countertop said ask about the top, instead of the shoring yes/no (got ${ids(lowers)})`);
  check(same(asked[0]?.kind.options, ["Comes off — detach & reset", "Comes off — remove & replace", "Stays up — shore it", "No countertop"]), `detach & reset or remove & replace, every time, or held up, or none (got ${JSON.stringify(asked[0]?.kind.options)})`);
  check(asked[0]?.prompt.includes("lower cabinets"), `naming the cabinets (got "${asked[0]?.prompt}")`);

  const answered = (answer) => withDerivedFields(applyAnswer(lowers, "room:0:countertop:withCabinets", answer)).rooms[0];
  const dr = answered("Comes off — detach & reset");
  check(same(dr.countertops, [{ action: "DETACH_AND_RESET", material: null }]) && dr.cabinetry[0].shoringRequired === false, `"comes off — detach & reset" creates the countertop and settles the shoring (got ${JSON.stringify([dr.countertops, dr.cabinetry[0].shoringRequired])})`);
  const afterDr = withDerivedFields(applyAnswer(lowers, "room:0:countertop:withCabinets", "Comes off — detach & reset"));
  check(ids(afterDr) === "room:0:countertop:0:material", `and its material is asked next (got ${ids(afterDr)})`);
  check(answered("Comes off — remove & replace").countertops[0]?.action === "REMOVE_AND_REPLACE", "\"comes off — remove & replace\" creates one to be replaced");
  const shored = answered("Stays up — shore it");
  check(shored.countertops.length === 0 && shored.cabinetry[0].shoringRequired === true, "\"stays up\" is shoring, with no countertop line");
  const none = answered("No countertop");
  check(none.countertops.length === 0 && none.cabinetry[0].shoringRequired === false, "\"no countertop\" is neither");
  for (const answer of ["Stays up — shore it", "No countertop"]) {
    check(qs(withDerivedFields(applyAnswer(lowers, "room:0:countertop:withCabinets", answer))).length === 0, `and once answered "${answer}" nothing more is asked`);
  }
  check(same(answered("maybe"), lowers.rooms[0]), "an unrecognised answer changes nothing, so it is asked again");

  check(ids(kitchenWith({ cabinetry: [cab({ extent: "UPPERS" })] })) === "room:0:cabinetry:0:shoringRequired", `upper cabinets have no countertop: they keep the shoring question (got ${ids(kitchenWith({ cabinetry: [cab({ extent: "UPPERS" })] }))})`);
  const toldTop = kitchenWith({ cabinetry: [cab()], countertops: [{ action: "REMOVE_AND_REPLACE", material: "LAMINATE" }] });
  check(ids(toldTop) === "room:0:cabinetry:0:shoringRequired", `a room whose countertop was said keeps the shoring question and is not asked about the top (got ${ids(toldTop)})`);
  const unknownExtent = kitchenWith({ cabinetry: [cab({ extent: null })] });
  check(ids(unknownExtent) === "room:0:cabinetry:0:extent", `with the extent unknown, only the extent is asked — it decides which question follows (got ${ids(unknownExtent)})`);
  check(qs(kitchenWith({ cabinetry: [cab({ shoringRequired: true })] })).length === 0, "a cabinet the PM said to shore is asked nothing");
  check(runToCompletion(claim, lowers).ok, "and a kitchen answered with first choices finishes");
}

/* ── A kitchen sink asks single or double, and how it is mounted ──────────────────────────────── */

/*
  Owner, 2026-11-10: "plumbing would be assumed a sink, should ask undermount or drop in". Extraction
  call 4 now records a kitchen sink; these questions were written for one long ago and never fired.
*/
{
  const sink = { fixtureType: "KITCHEN_SINK", action: "DETACH_AND_RESET", basinCount: null, mount: null, sinkAlsoNeeded: null, topDetached: null, topKept: null, topMaterial: null, sinkFaucetSaved: null, grade: null, includesSurround: null, surroundMaterial: null };
  const kitchen = withDerivedFields(extractionWith([room("Kitchen", { plumbingFixtures: [sink] })]));
  const asked = nextQuestions(claim, kitchen).filter((q) => q.id.includes(":plumbing:"));
  check(same(asked.map((q) => q.id), ["room:0:plumbing:0:basinCount", "room:0:plumbing:0:mount"]), `a kitchen sink asks its basins and its mount, nothing else (got ${asked.map((q) => q.id).join(", ")})`);
  check(asked[1]?.prompt === "How is the kitchen sink mounted — undermount, drop-in, or other?" && same(asked[1]?.kind.options, ["Undermount", "Drop-in", "Other"]), `naming the kitchen sink (got "${asked[1]?.prompt}")`);
  const mounted = (answer) => applyAnswer(kitchen, "room:0:plumbing:0:mount", answer).rooms[0].plumbingFixtures[0].mount;
  check(mounted("Undermount") === "UNDERMOUNT" && mounted("Drop-in") === "DROP_IN", "and records the mount the scope's faucet line turns on");
  check(runToCompletion(claim, kitchen).ok, "and a kitchen with a sink finishes");
}

/* ── Every range is asked gas or electric ─────────────────────────────────────────────────────── */

// Owner, 2026-11-10: "range - electric or gas". A gas range has a line to disconnect and is priced apart.
{
  const kitchen = (appliances) => withDerivedFields(extractionWith([room("Kitchen", { appliances })]));
  const fuelQs = (tree) => nextQuestions(claim, tree).filter((q) => q.id.endsWith(":fuel"));
  const asked = fuelQs(kitchen([{ type: "FRIDGE", action: null }, { type: "RANGE", action: null }]));
  check(same(asked.map((q) => q.id), ["room:0:appliance:1:fuel"]), `a range is asked its fuel, nothing else is (got ${asked.map((q) => q.id).join(", ")})`);
  check(asked[0]?.prompt === "Is the range gas or electric?" && same(asked[0]?.kind.options, ["Electric", "Gas"]), `as gas or electric (got "${asked[0]?.prompt}" ${JSON.stringify(asked[0]?.kind.options)})`);
  const tree = kitchen([{ type: "RANGE", action: null }]);
  const fuel = (answer) => applyAnswer(tree, "room:0:appliance:0:fuel", answer).rooms[0].appliances[0].fuel;
  check(fuel("Gas") === "GAS" && fuel("Electric") === "ELECTRIC", "and records it");
  check(fuel("propane?") === null && fuelQs(withDerivedFields(applyAnswer(tree, "room:0:appliance:0:fuel", "propane?"))).length === 1, "an unrecognised answer leaves it open, so it is asked again");
  check(fuelQs(kitchen([{ type: "RANGE", action: null, fuel: "GAS" }])).length === 0, "and a range whose fuel is known is not asked");
  check(!isRepairOnlyQuestion("room:0:appliance:0:fuel") && !isEmergencyOnlyQuestion("room:0:appliance:0:fuel"), "it names both halves, so it is asked whatever the phases");
}

/* ── "All appliances" asks which, as a pick list ──────────────────────────────────────────────── */

/*
  Owner, 2026-11-10: "I say all appliances but not whats there, should be able to select fridge,
  range - electric or gas, dishwasher". Extraction flags appliances spoken of without names; the
  room asks once which, any number of them, and each pick becomes an appliance record.
*/
{
  const kitchen = (o = {}) => withDerivedFields(extractionWith([room("Kitchen", { appliancesUnnamed: true, ...o })]));
  const which = (tree) => nextQuestions(claim, tree).filter((q) => q.id.endsWith(":appliances:which"));
  const asked = which(kitchen());
  check(asked.length === 1 && asked[0].id === "room:0:appliances:which" && asked[0].kind.type === "multiChoice", `one pick-list question for the room (got ${asked.map((q) => `${q.id} ${q.kind.type}`).join(", ")})`);
  check(
    same(asked[0]?.kind.options, ["Fridge", "Range – electric", "Range – gas", "Dishwasher", "Built-in microwave", "Range hood", "Built-in oven", "Cooktop", "Washer", "Dryer"]) && asked[0]?.kind.none === "None of these",
    `the appliances, a range as electric or gas, and a way to say none (got ${JSON.stringify(asked[0]?.kind)})`,
  );
  const named = which(kitchen({ appliances: [{ type: "FRIDGE", action: null }, { type: "RANGE", action: null }] }))[0]?.kind.options ?? [];
  check(!named.includes("Fridge") && !named.some((o) => o.startsWith("Range –")) && named.includes("Dishwasher"), `what the room already has is left off (got ${JSON.stringify(named)})`);

  const answered = (answer, o) => withDerivedFields(applyAnswer(kitchen(o), "room:0:appliances:which", answer));
  const picked = answered("Fridge|Range – gas|Dishwasher");
  check(
    same(picked.rooms[0].appliances, [{ type: "FRIDGE", action: null }, { type: "RANGE", action: null, fuel: "GAS" }, { type: "DISHWASHER", action: null }]) && picked.rooms[0].appliancesUnnamed === false,
    `each pick becomes an appliance, the range with its fuel, and the question is settled (got ${JSON.stringify(picked.rooms[0].appliances)} / ${picked.rooms[0].appliancesUnnamed})`,
  );
  check(nextQuestions(claim, picked).filter((q) => /:appliances?:/.test(q.id)).length === 0, "so nothing more is asked — not even the range's fuel, which the pick gave");
  const none = answered("None of these");
  check(none.rooms[0].appliances.length === 0 && none.rooms[0].appliancesUnnamed === false && which(none).length === 0, "\"None of these\" settles it with nothing added");
  for (const junk of ["", "Toaster"]) {
    check(answered(junk).rooms[0].appliancesUnnamed === true && which(answered(junk)).length === 1, `an answer with no real pick (${JSON.stringify(junk)}) changes nothing, so it is asked again`);
  }
  check(answered("Dishwasher", { appliances: [{ type: "DISHWASHER", action: "RESET_ONLY" }] }).rooms[0].appliances.length === 1, "a pick the room already has is not doubled");
  check(which(kitchen({ appliancesUnnamed: false })).length === 0 && which(kitchen({ appliancesUnnamed: null })).length === 0, "and a room with nothing unnamed is not asked");

  const q = asked[0];
  check(!isQuestionAnswered(q, undefined) && !isQuestionAnswered(q, ""), "nothing tapped is not an answer");
  check(isQuestionAnswered(q, "Fridge|Dishwasher") && isQuestionAnswered(q, "None of these"), "one or more picks is, and so is none");
  check(!isQuestionAnswered(q, "Toaster"), "and a label that is not on the list is not");
  check(runToCompletion(claim, kitchen()).ok, "and a kitchen of unnamed appliances finishes");
}

/* ── Floor protection for the travel path (owner, 2026-12-01) ─────────────────────────────────── */

/*
  "On most water claims we can ask if a floor protection is needed for a travel path to the work area
  in the home and how much in linear feet." One claim-level yes/no, the length behind a yes, and a
  General line in each phase.
*/
{
  const { isTravelPathQuestion, normalizeStoredExtraction, travelPathLine, emptyLoss } = mod;
  const PROTECT = "loss:travelPathProtection";
  const LF = "loss:travelPathLF";
  const job = () => extractionWith([room("Basement", { flooring: [{ ...canonicalRecordShapes().flooring, type: "CARPET", disposition: "REMOVE_AND_DISPOSE", phaseUncertain: false }] })]);
  const asked = (c, e) => nextQuestions(c, withDerivedFields(e));
  const askedIds = (c, e) => asked(c, e).map((q) => q.id);

  // The question.
  const first = asked(claim, job()).find((q) => q.id === PROTECT);
  check(first !== undefined, "travel path: a water claim with Emergency and Repair is asked whether the travel path needs floor protection");
  check(first?.roomName === null && first?.kind.type === "yesNo", "travel path: as one yes/no for the whole claim, under Loss Details (no room)");
  check(first?.prompt === "Is floor protection needed for a travel path to the work area?", `travel path: in plain words (got "${first?.prompt}")`);
  check(!askedIds(claim, job()).includes(LF), "travel path: the length is not asked before the yes");
  check(isTravelPathQuestion(PROTECT) && isTravelPathQuestion(LF) && !isTravelPathQuestion("loss:hvacInspectionRequired"), "travel path: the pair is told apart by id");
  check(!isEmergencyOnlyQuestion(PROTECT) && !isRepairOnlyQuestion(PROTECT) && !isEmergencyOnlyQuestion(LF) && !isRepairOnlyQuestion(LF), "travel path: neither phase's own — its line is in both");

  // The follow-up.
  const yes = applyAnswer(job(), PROTECT, "Yes");
  check(yes.loss.travelPathProtection === true && yes.loss.travelPathLF === null, "travel path: a yes is recorded, with no length yet");
  const follow = asked(claim, yes).find((q) => q.id === LF);
  check(follow !== undefined && follow.roomName === null && follow.kind.type === "decimal", "travel path: a yes opens the linear-feet question, claim-level, as a number");
  check(/linear feet \(LF\)/.test(follow?.prompt ?? ""), `travel path: the follow-up names linear feet (got "${follow?.prompt}")`);
  check(!askedIds(claim, yes).includes(PROTECT), "travel path: and the yes/no is not asked again");

  // The answer applied.
  const forty = applyAnswer(yes, LF, "40");
  check(forty.loss.travelPathLF === 40, "travel path: 40 is recorded as 40 LF");
  check(!askedIds(claim, forty).some(isTravelPathQuestion), "travel path: once answered, neither is asked again");
  check(applyAnswer(yes, LF, "-5").loss.travelPathLF === null && applyAnswer(yes, LF, "lots").loss.travelPathLF === null, "travel path: a negative or a word is not a length — the question stays open");
  check(applyAnswer(yes, LF, "12.5").loss.travelPathLF === 12.5, "travel path: a part foot is kept");

  // A no.
  const no = applyAnswer(job(), PROTECT, "No");
  check(no.loss.travelPathProtection === false && !askedIds(claim, no).some(isTravelPathQuestion), "travel path: a no closes it, with no length asked");
  check(applyAnswer(no, LF, "40").loss.travelPathLF === null, "travel path: a length typed next to a no is not recorded");
  check(applyAnswer(forty, PROTECT, "no").loss.travelPathLF === null, "travel path: changing a yes to a no takes the length with it");

  // Both on one screen, the way the page folds answers in.
  const round = resolveRound(claim, job(), { [PROTECT]: "yes", [LF]: "35" });
  check(round.extraction.loss.travelPathProtection === true && round.extraction.loss.travelPathLF === 35, "travel path: yes and 35 on one screen are both applied");
  const shown = round.display.map((q) => q.id);
  check(shown.indexOf(LF) === shown.indexOf(PROTECT) + 1, "travel path: the length shows directly under its yes/no");
  const retracted = resolveRound(claim, job(), { [PROTECT]: "no", [LF]: "35" });
  check(retracted.extraction.loss.travelPathLF === null && !retracted.display.some((q) => q.id === LF), "travel path: flipped to no, the typed length is dropped and its box goes");

  // Which claims are asked.
  const phases = (scopePhases, over = {}) => ({ ...claim, scopePhases, ...over });
  check(askedIds(phases(["EMERGENCY"]), job()).includes(PROTECT), "travel path: asked with Emergency alone");
  check(askedIds(phases(["REPAIR"]), job()).includes(PROTECT), "travel path: asked with Repair alone");
  check(askedIds(phases(["EMERGENCY", "REPAIR", "CONTENTS"]), job()).includes(PROTECT), "travel path: asked alongside a contents assignment");
  check(!askedIds(phases(["CONTENTS"]), job()).includes(PROTECT), "travel path: not asked on a contents-only claim");
  check(!askedIds(phases(["REMEDIATION"], { lossType: "REMEDIATION" }), job()).includes(PROTECT), "travel path: not asked on a remediation-only claim");
  check(!askedIds(phases(["EMERGENCY", "REPAIR"], { lossType: "FIRE" }), job()).includes(PROTECT), "travel path: not asked on a fire claim — the owner asked for water claims");
  check(!askedIds(claim, extractionWith([])).includes(PROTECT), "travel path: not asked with no room to walk to");
  // Owner, 2026-12-01: "doesn't need to be on DGIG for now".
  check(!askedIds(phases(["EMERGENCY", "REPAIR"], { insurer: "DGIG (Desjardins)" }), job()).includes(PROTECT), "travel path: not asked on a DGIG claim");
  check(!askedIds(phases(["EMERGENCY", "REPAIR"], { insurer: "Desjardins" }), yes).includes(LF), "travel path: nor its length, even after a yes");
  check(!askedIds(phases(["CONTENTS"]), yes).includes(LF), "travel path: and the length is held back with it");

  // A claim saved before this existed is asked too, rather than skipped as undefined.
  const old = job();
  delete old.loss.travelPathProtection;
  delete old.loss.travelPathLF;
  check(!askedIds(claim, old).includes(PROTECT), "travel path (control): an unnormalised old loss would never be asked");
  const brought = normalizeStoredExtraction(old);
  check(brought.loss.travelPathProtection === null && brought.loss.travelPathLF === null && brought.loss.category === 1, "travel path: an older saved claim gets both fields, keeping its own values");
  check(askedIds(claim, brought).includes(PROTECT), "travel path: so it is asked on reopening");
  check(normalizeStoredExtraction(forty).loss.travelPathLF === 40, "travel path: and an answered claim keeps its answer through a reload");
  check(emptyLoss().travelPathProtection === null && emptyLoss().travelPathLF === null, "travel path: an empty loss starts unasked");

  // The line.
  const line = (travelPathProtection, travelPathLF) => travelPathLine({ ...emptyLoss(), travelPathProtection, travelPathLF });
  check(line(true, 40) === "Floor protection – travel path – 40 LF", `travel path: the line reads "Floor protection – travel path – 40 LF" (got "${line(true, 40)}")`);
  check(line(true, 12.5) === "Floor protection – travel path – 12.5 LF", "travel path: a part foot is written as given");
  check(line(true, null) === "Floor protection – travel path", "travel path: a yes with no length yet still gets its line, without a number");
  check(line(false, null) === null && line(null, null) === null && line(false, 40) === null, "travel path: no line for a no, or for nobody having said");

  check(runToCompletion(claim, job()).ok && runToCompletion(claim, job(), (q) => (q.id === PROTECT ? "No" : undefined)).ok, "travel path: the claim finishes either way");
}

rmSync(outDir, { recursive: true, force: true });

for (const f of failures) console.error("  FAIL " + f);
console.log(`\n  ${passed} passed, ${failures.length} failed\n`);
process.exit(failures.length === 0 ? 0 : 1);
