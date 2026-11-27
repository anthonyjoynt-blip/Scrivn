/**
 * When a page left open across a deploy should reload itself (2026-11-27). The owner tested a fix from a window opened
 * before it was deployed: the page ran the old code, and he paid for a read that never used the fix. Pure, so the rule
 * can be tested without a browser; components/VersionWatch.tsx asks it.
 *
 * Reload only:
 *   - when the live build is known and differs from this page's;
 *   - when the person has just come back to the page (it is asked then, never under their hands);
 *   - with nothing in flight (a paid read, a generation, a save: `requestsInFlight`), so nothing paid for is thrown away;
 *   - with no text box in use, so nothing being typed is lost;
 *   - once per live build, so a page that somehow still runs old code after its reload never loops.
 */
export interface ReloadCheck {
  /** The stamp this page was built with. */
  mine: string | null | undefined;
  /** The stamp /api/version answered with: the newest deployment's. */
  live: string | null | undefined;
  /** Requests through netFetch not yet answered. */
  inFlight: number;
  /** Whether a text box or other editable thing has focus. */
  editing: boolean;
  /** The live build this tab last reloaded itself for, if any (kept for the tab's session). */
  reloadedFor: string | null;
}

export type ReloadDecision = "reload" | "wait" | "stay";

export function reloadDecision(c: ReloadCheck): ReloadDecision {
  if (!c.mine || !c.live || c.live === c.mine) return "stay";
  if (c.reloadedFor === c.live) return "stay";
  if (c.inFlight > 0 || c.editing) return "wait";
  return "reload";
}
