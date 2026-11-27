/**
 * When a page left open across a deploy reloads itself (lib/versionWatch.ts, 2026-11-27).
 *
 *   npm run test:version
 */
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const out = join(mkdtempSync(join(tmpdir(), "version-")), "b.mjs");
await build({ entryPoints: [join(root, "lib", "versionWatch.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "error" });
const { reloadDecision } = await import(pathToFileURL(out).href);

let passed = 0;
let failed = 0;
const check = (ok, message) => (ok ? passed++ : (failed++, console.log(`  FAIL ${message}`)));
const base = { mine: "100", live: "200", inFlight: 0, editing: false, reloadedFor: null };

check(reloadDecision(base) === "reload", "a newer build live, nothing going on: reload");
check(reloadDecision({ ...base, live: "100" }) === "stay", "the same build: stay");
check(reloadDecision({ ...base, live: null }) === "stay", "no answer from the server: stay");
check(reloadDecision({ ...base, mine: undefined }) === "stay", "a page with no stamp (development): stay");
check(reloadDecision({ ...base, inFlight: 1 }) === "wait", "a paid read or a save in flight: wait for it");
check(reloadDecision({ ...base, editing: true }) === "wait", "typing in a box: wait");
check(reloadDecision({ ...base, reloadedFor: "200" }) === "stay", "already reloaded for this build: never loop");
check(reloadDecision({ ...base, reloadedFor: "150" }) === "reload", "reloaded for an older one: reload for this one");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
