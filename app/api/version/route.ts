import { NextResponse } from "next/server";

/**
 * `GET /api/version`: the stamp of the build serving this request (next.config.mjs `NEXT_PUBLIC_BUILD_STAMP`), which is
 * always the newest deployment's. A page compares it with the stamp it was built with and reloads itself when they
 * differ (components/VersionWatch.tsx, 2026-11-27). Public, tiny, never cached.
 */
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ build: process.env.NEXT_PUBLIC_BUILD_STAMP ?? null }, { headers: { "Cache-Control": "no-store" } });
}
