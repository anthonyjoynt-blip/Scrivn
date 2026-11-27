"use client";

import { useEffect } from "react";
import { requestsInFlight } from "@/lib/connectivity";
import { reloadDecision } from "@/lib/versionWatch";

/** This page's build, inlined when it was built (next.config.mjs). */
const MINE = process.env.NEXT_PUBLIC_BUILD_STAMP;
/** Kept for the tab's session: the live build this tab last reloaded itself for, so it can never loop. */
const RELOADED_FOR = "scrivn.reloadedFor";
/** While waiting for a read or a save to finish, or for typing to stop, how often to look again. */
const RETRY_MS = 5_000;

/**
 * Reloads a page left open across a deploy when the person comes back to it (2026-11-27), so nobody runs yesterday's code
 * after a fix is live. Asked on returning to the tab or window, never while they work in it; see lib/versionWatch.ts for
 * what makes it wait. Production only, and quiet when offline.
 */
export function VersionWatch() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !MINE) return;
    let checking = false;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const reloadedFor = (): string | null => {
      try {
        return sessionStorage.getItem(RELOADED_FOR);
      } catch {
        return null;
      }
    };
    const editing = (): boolean => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
    };

    const check = async () => {
      if (checking || document.visibilityState !== "visible" || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
      checking = true;
      try {
        const res = await fetch("/api/version", { cache: "no-store" });
        if (!res.ok) return;
        const { build } = (await res.json()) as { build?: unknown };
        const live = typeof build === "string" ? build : null;
        const decision = reloadDecision({ mine: MINE, live, inFlight: requestsInFlight(), editing: editing(), reloadedFor: reloadedFor() });
        if (decision === "reload" && live) {
          try {
            sessionStorage.setItem(RELOADED_FOR, live);
          } catch {
            // No session storage: still reload; the page that comes back has the new code.
          }
          window.location.reload();
        } else if (decision === "wait") {
          if (retry) clearTimeout(retry);
          retry = setTimeout(() => void check(), RETRY_MS);
        }
      } catch {
        // Offline or the server not answering: nothing to do until next time.
      } finally {
        checking = false;
      }
    };

    const onBack = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    window.addEventListener("pageshow", onBack);
    return () => {
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
      window.removeEventListener("pageshow", onBack);
      if (retry) clearTimeout(retry);
    };
  }, []);
  return null;
}
