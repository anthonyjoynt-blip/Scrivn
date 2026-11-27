import { createServerClient } from "@supabase/ssr";
import { NextRequest, NextResponse } from "next/server";
import { TEAM_INVITE_PATH, isTeamsEnabled } from "@/lib/teamsGate";

/**
 * Runs in front of every request this app serves (see `config.matcher` at the bottom), pages and
 * API routes alike, and does two jobs in this order:
 *
 *  1. Refresh the Supabase auth session. Access tokens are short-lived; without a refresh on each
 *     request, a logged-in user gets silently logged out mid-session. This is why the middleware
 *     runs on every route, not only the protected ones.
 *  2. Gate the request. Exactly the same set of routes is protected as under the old shared-password
 *     gate this replaced — only the proof of admission changed (a real per-user Supabase session
 *     instead of one HMAC'd cookie everybody shared).
 *
 * Two things here are easy to get subtly wrong and are called out at their line:
 * - `getClaims()`, never `getSession()`, is what authorizes a request server-side.
 * - Any response returned from here must carry the cookies Supabase just set, or the refreshed
 *   token never reaches the browser and the user is logged out on the next request.
 */

/**
 * Pages whose whole purpose is signing in. Reachable signed out — and redirected AWAY from when
 * already signed in, since showing a login form to someone who's logged in is just a dead end.
 *
 * `/reset-password` is deliberately NOT in here. Clicking the emailed reset link runs through
 * `/auth/confirm`, which exchanges the token for a real (recovery) session before redirecting on —
 * so by the time the user lands on `/reset-password` they are signed in and pass the normal check.
 * Anyone reaching it without having gone through that link has no session and gets bounced to
 * `/login`, which is exactly right: without it, that page would let a signed-out visitor set a
 * password.
 */
const AUTH_PAGES = new Set(["/login", "/signup", "/forgot-password"]);

/**
 * Pages open to everyone, signed in or out, with no redirect either way.
 *
 * The five marketing pages are the public face of the site — they have to be readable by strangers,
 * which is the entire point of them, and equally must not bounce a signed-in customer away. That
 * second half matters for `/pricing` in particular: a subscriber reaching it to change plans can't
 * be redirected home, or upgrading becomes impossible.
 *
 * NEXT_PUBLIC_SHOW_MARKETING_NAV hides the links to these pages; it deliberately has no effect
 * here. The pages stay directly reachable by URL whether or not the site advertises them.
 */
const PUBLIC_PAGES = new Set(["/", "/how-it-works", "/scan", "/drying-calculator", "/drop-a-sketch", "/pricing", "/faq", "/contact", "/auth/auth-code-error", "/pair", "/scan-guide", "/account/delete", "/scan/ready"]);
/*
  `/drop-a-sketch` (Drop a sketch or scope, app/drop-a-sketch/page.tsx) turns photos of a hand-drawn sketch into a
  scaled plan, and a written scope into a tidied one. Tracing a sketch is free and stays in the browser; the paid
  reads are their own routes, /api/hand-sketch/read and /api/scope-upload/read, which stay signed-in only like every
  /api route not listed in PUBLIC_ROUTES.
*/
/*
  `/account/delete` is how to delete an account (app/(app)/account/delete): Google Play requires a web page
  that explains it to someone who is NOT signed in, as well as the button in the app. Signed out it says
  what deleting does and how; signed in it has the form.

  `/scan/ready` is where the confirmation link of an account made in Scrivn Scan lands: it says to go back
  to the app and sign in, and shows nothing of the account.
*/
/*
  `/drying-calculator` is the public drying equipment calculator (app/drying-calculator/page.tsx): arithmetic in
  the browser, nothing of any account on it, and meant to be found by people who have never signed up.
*/
/*
  `/scan` is Scrivn Scan's own product page with its plan (app/scan/page.tsx): where the app's
  plain-text "scrivn.ca/scan" sends someone who found Scan on Google Play.
*/
/*
  `/scan-guide` is the Scrivn Scan tester guide: static instructions a tester reads on their phone, most
  with no Scrivn account at all (Scan is tested as a product of its own). See app/scan-guide/page.tsx.
*/
/*
  `/pair` is where the pairing QR on the Account page points. It is meant to be scanned from inside
  the companion app, which never opens it — but a phone's own camera app will, and that visitor must
  land on a sentence saying what to do, not on the login form with the code riding along in the
  redirect. The page is static instructions with nothing of the account on it, and it never reads or
  echoes the code in its query. See app/pair/page.tsx.
*/

/**
 * Route Handlers reachable while signed out: the email-confirmation landing point, sign-out
 * (harmless, and must work even if the session is already half-gone), and the Stripe webhook.
 *
 * The webhook has to be here because Stripe's servers call it with no cookies and no session —
 * gating it on a login would simply break billing. It is NOT unauthenticated in effect: it verifies
 * Stripe's cryptographic signature on every request and rejects anything unsigned, which is a
 * stronger check than a session cookie. See app/api/webhooks/stripe/route.ts.
 *
 * `/api/contact` is the marketing contact form's endpoint. It has to accept requests with no
 * session for the same reason the page does — a contact form exists for people who don't have an
 * account. It does its own validation, size-capping, bot filtering and per-IP throttling; see
 * app/api/contact/route.ts.
 */
const PUBLIC_ROUTES = new Set(["/auth/confirm", "/api/logout", "/api/webhooks/stripe", "/api/contact", "/scan-download", "/api/signup", "/api/version"]);
/*
  `/api/signup` is the sign-up form's endpoint (lib/signup.ts): it exists for people without an account. It
  checks the gate (NEXT_PUBLIC_SIGNUPS_OPEN) and the per-address and per-day limits itself.
*/
/*
  `/scan-download` sends a tester to the newest Scrivn Scan build (app/scan-download/route.ts) - before the Play
  listing, the way testers install it, and they have no account to sign in with.
*/

/**
 * The web app manifest and its icons, which must answer to a request carrying no session.
 *
 * Found live rather than locally: with everything else in place, /manifest.webmanifest redirected to
 * the login page and the browser received an HTML document where it expected JSON. Installability
 * fails silently at that point — no error, no prompt, and every meta tag on the page still looks
 * correct, which is exactly why it survived a local check where nothing is signed out.
 *
 * A browser fetches the manifest and its icons before anyone has signed in, and for the icons often
 * without credentials at all. None of it is claim data: a name, a colour and a picture. Serving them
 * to an anonymous request gives away nothing that the marketing site does not already say out loud.
 */
function isInstallAsset(pathname: string): boolean {
  return (
    pathname === "/manifest.webmanifest" ||
    pathname.startsWith("/icons/") ||
    /*
      The service worker and the page it shows when the network is gone.

      `/sw.js` must return JavaScript to an anonymous request or it never registers, and Chrome then
      offers "create shortcut" rather than an install. `/offline` is fetched by the worker while
      installing — before anyone has necessarily signed in — and is a static page about connectivity
      with nothing in it that belongs to a claim.
    */
    pathname === "/sw.js" ||
    pathname === "/offline"
  );
}

export async function middleware(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    // Same fail-open-in-dev / fail-closed-in-production split the shared-password gate used: local
    // work on the scoping pipeline shouldn't require standing up a Supabase project first, but a
    // deploy that's missing its env vars must never silently serve an unprotected app.
    if (process.env.NODE_ENV !== "production") {
      return NextResponse.next();
    }
    return new NextResponse("Site is not configured.", { status: 503 });
  }

  // `supabaseResponse` accumulates any auth cookies Supabase refreshes below. Whatever this
  // function ultimately returns has to carry those cookies — see `withAuthCookies`.
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        supabaseResponse = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          supabaseResponse.cookies.set(name, value, options);
        }
      },
    },
  });

  // Do not put other code between creating the client above and this call. `getClaims()` is what
  // triggers the token refresh, and anything in between can end up running against a stale session.
  //
  // `getClaims()` rather than `getSession()` is deliberate and load-bearing: `getSession()` only
  // reads the cookie and trusts it, and a cookie is attacker-controllable, so it cannot authorize
  // anything server-side. `getClaims()` verifies the JWT's signature against the project's public
  // keys before returning, which is what makes the check below meaningful.
  const { data } = await supabase.auth.getClaims();
  const isSignedIn = data?.claims != null;

  const { pathname } = request.nextUrl;

  /** Copies the refreshed auth cookies onto a response that isn't `supabaseResponse` itself. */
  function withAuthCookies(response: NextResponse): NextResponse {
    for (const cookie of supabaseResponse.cookies.getAll()) {
      response.cookies.set(cookie);
    }
    return response;
  }

  /*
    `/api/device/` (singular) is the paired phone's door, and is open here for the reason the Stripe
    webhook is: the caller has no cookies and no session — it is a phone, not a browser — so a login
    gate would simply break scanning. And exactly like the webhook, these routes are NOT
    unauthenticated in effect. Every request carries a bearer device token, and every SQL function
    the routes call checks its hash before doing anything at all; a request without one is answered
    401 before a database client is even built. See lib/deviceRepo.ts.

    `/api/devices` (plural) is the other end of the same feature — the Account page minting a code
    and listing phones — and is driven by a signed-in person, so it stays behind the cookie check
    with everything else. The `/` after `device` is what keeps the two apart.
  */
  /*
    The team invitation page (app/(app)/team/invite) is opened from an email, often before signing in,
    and must say who invited whom before it asks anyone to sign in — so it is public, but ONLY while
    TEAMS_ENABLED is on (lib/teamsGate.ts). While teams are dormant it is not in any list here, and a
    signed-out visitor is sent to the login form exactly as for any other path. The page reads nothing
    of anyone's account until they are signed in, and the token in its link is the only thing it
    looks up.
  */
  const openInvitePage = pathname === TEAM_INVITE_PATH && isTeamsEnabled();

  if (PUBLIC_ROUTES.has(pathname) || PUBLIC_PAGES.has(pathname) || isInstallAsset(pathname) || pathname.startsWith("/api/device/") || openInvitePage) {
    return supabaseResponse;
  }

  if (isSignedIn) {
    // Nothing to do on a sign-in page once you're already in. Sent to /claim rather than / —
    // / is the public marketing home now, and someone who just signed in wants the tool.
    if (AUTH_PAGES.has(pathname)) {
      return withAuthCookies(NextResponse.redirect(new URL("/claim", request.url)));
    }
    return supabaseResponse;
  }

  if (AUTH_PAGES.has(pathname)) {
    return supabaseResponse;
  }

  // Signed out, on something protected. API routes get a status code a fetch() can act on; pages
  // get sent to the login form, remembering where they were headed.
  if (pathname.startsWith("/api/")) {
    return withAuthCookies(NextResponse.json({ error: "Not authenticated." }, { status: 401 }));
  }

  // Every path that reaches here is protected (the public ones returned above), so there's always
  // somewhere worth sending them back to after they sign in.
  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("next", pathname + request.nextUrl.search);
  return withAuthCookies(NextResponse.redirect(loginUrl));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
