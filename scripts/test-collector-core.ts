/**
 * Asserts the portable collector core routes and shapes events as the
 * Cloudflare worker has always done.
 *
 *   node --experimental-strip-types scripts/test-collector-core.ts
 *
 * The core was lifted out of the generated worker so four more platforms can
 * share it. Lifting logic out of a thing that works is exactly where a
 * behavioural change sneaks in unnoticed, and the consequences here are silent
 * in both directions: a same-origin check that loosened turns every collector
 * into a conversion-forging endpoint, and an event field that stopped being
 * populated degrades match rates with nothing in any log to say so.
 *
 * Runs in node with no platform at all, which is the point of the core
 * performing no I/O.
 */
import {
  buildEvent,
  clamp,
  decide,
  injectIntoHead,
  isCollectorPath,
  readCookie,
  sameOriginOnly,
  type CollectorConfig,
  type NeutralRequest,
} from "../collector/core/collector.ts";

const CONFIG: CollectorConfig = {
  backendUrl: "https://example.supabase.co/functions/v1/zeroconfig-router",
  accountId: "11111111-2222-4333-8444-555555555555",
  signature: "v1.1." + "a".repeat(64),
  collector: "test/1.0.0",
  prefix: "abcdef012345",
  clientScript: "/* client */",
};

let failures = 0;
let checks = 0;

function ok(condition: boolean, what: string): void {
  checks++;
  if (condition) return;
  failures++;
  console.error(`  FAIL  ${what}`);
}

function req(over: Partial<NeutralRequest> & { headers?: Record<string, string> }): NeutralRequest {
  const h = over.headers ?? {};
  return {
    method: over.method ?? "GET",
    path: over.path ?? "/",
    query: over.query ?? "",
    host: over.host ?? "shop.example.com",
    header: (name) => h[name.toLowerCase()] ?? null,
    bodyText: over.bodyText ?? null,
    clientIp: over.clientIp ?? null,
  };
}

/** A same-origin POST, as our own script makes it. */
function post(path: string, body: unknown, extra: Record<string, string> = {}): NeutralRequest {
  return req({
    method: "POST",
    path,
    bodyText: JSON.stringify(body),
    headers: { "sec-fetch-site": "same-origin", ...extra },
  });
}

console.log("collector core\n");

// --- cookies ---------------------------------------------------------------

ok(readCookie("_zc_gclid=abc", "_zc_gclid") === "abc", "reads a lone cookie");
ok(readCookie("a=1; _zc_gclid=abc; b=2", "_zc_gclid") === "abc", "reads a cookie among others");
ok(readCookie(" _zc_gclid = abc ", "_zc_gclid") === "abc", "tolerates surrounding spaces");
ok(readCookie("_zc_gclid=a%20b", "_zc_gclid") === "a b", "percent-decodes a value");
ok(readCookie("_zc_gclid=%E0%A4%A", "_zc_gclid") === null, "a malformed escape reads as absent");
ok(readCookie(null, "_zc_gclid") === null, "no cookie header reads as absent");
ok(readCookie("other=1", "_zc_gclid") === null, "a missing cookie reads as absent");
// Prefix collisions matter: _zc_gclid must not be matched by _zc_gclid_old.
ok(readCookie("_zc_gclid_old=x; _zc_gclid=y", "_zc_gclid") === "y", "matches the exact name only");

// --- clamping --------------------------------------------------------------

ok(clamp("abc", 2) === "ab", "clamps to the limit");
ok(clamp("", 10) === null, "an empty string is null, not empty");
ok(clamp(undefined, 10) === null, "undefined is null");
ok(clamp(42, 10) === null, "a number is null rather than coerced");
ok(clamp({ toString: () => "x" }, 10) === null, "an object is null rather than stringified");

// --- same-origin -----------------------------------------------------------

ok(sameOriginOnly(req({ headers: { "sec-fetch-site": "same-origin" } })), "same-origin accepted");
for (const site of ["cross-site", "same-site", "none"]) {
  ok(
    !sameOriginOnly(req({ headers: { "sec-fetch-site": site } })),
    `sec-fetch-site: ${site} refused`,
  );
}
ok(
  sameOriginOnly(
    req({ headers: { origin: "https://shop.example.com" }, host: "shop.example.com" }),
  ),
  "matching Origin accepted where sec-fetch-site is absent",
);
ok(
  !sameOriginOnly(req({ headers: { origin: "https://evil.example.com" } })),
  "foreign Origin refused",
);
// A sibling host is not the same origin; cookies are not shared with it.
ok(
  !sameOriginOnly(
    req({ headers: { origin: "https://other.example.com" }, host: "shop.example.com" }),
  ),
  "a different subdomain is refused",
);
ok(!sameOriginOnly(req({ headers: { origin: "not a url" } })), "an unparseable Origin is refused");
// The Origin path must not depend on a global URL: njs does not reliably
// provide one, and a ReferenceError caught as "not same origin" would refuse
// every browser that sends Origin without Sec-Fetch-Site.
const realURL = globalThis.URL;
try {
  // Deliberately removing a global, to simulate njs.
  delete (globalThis as { URL?: unknown }).URL;
  ok(
    sameOriginOnly(
      req({ headers: { origin: "https://shop.example.com" }, host: "shop.example.com" }),
    ),
    "matching Origin still accepted with no global URL",
  );
  ok(
    sameOriginOnly(
      req({ headers: { origin: "https://shop.example.com:443" }, host: "shop.example.com" }),
    ),
    "a default https port is normalised away with no global URL",
  );
  ok(
    !sameOriginOnly(req({ headers: { origin: "https://evil.example.com" } })),
    "foreign Origin still refused with no global URL",
  );
  ok(
    !sameOriginOnly(req({ headers: { origin: "not a url" } })),
    "an unparseable Origin still refused with no global URL",
  );
  ok(
    !sameOriginOnly(req({ headers: { origin: "https://shop.example.com/path" } })),
    "an Origin with a path is refused with no global URL",
  );
} finally {
  globalThis.URL = realURL;
}
// The open-relay default. If this ever passes, anything that is not a browser
// can post forged conversions.
ok(!sameOriginOnly(req({})), "neither header present is refused");

// --- routing ---------------------------------------------------------------

const script = decide(req({ path: `/assets/js/${CONFIG.prefix}.js` }), CONFIG);
ok(script.action === "serve-script", "serves the client script at its path");
ok(
  script.action === "serve-script" && script.cacheSeconds === 300,
  "the script is cached for 300s",
);

const config = decide(req({ path: `/${CONFIG.prefix}/c` }), CONFIG);
ok(config.action === "relay", "the config path relays to the backend");
ok(config.action === "relay" && config.cacheSeconds === 60, "config is cached for 60s");
ok(
  config.action === "relay" &&
    config.forward.headers["X-ZeroConfig-Signature"] === CONFIG.signature,
  "the forward carries the credential",
);
ok(
  config.action === "relay" && config.forward.headers["X-ZeroConfig-Collector"] === "test/1.0.0",
  "the forward identifies the collector",
);
ok(
  config.action === "relay" && JSON.stringify(config.fallback) === '{"bridges":[],"selectors":[]}',
  "the config fallback is empty rules, not an error",
);

const passthrough = decide(req({ path: "/about" }), CONFIG);
ok(passthrough.action === "origin", "an unrelated path goes to the origin");
ok(
  passthrough.action === "origin" &&
    passthrough.injectIntoHead === `<script src="/assets/js/${CONFIG.prefix}.js" async></script>`,
  "the origin response carries the tag to inject",
);
// The config path answers GET only; a POST to it is not ours and must not 404
// the customer's own site.
ok(
  decide(req({ path: `/${CONFIG.prefix}/c`, method: "POST" }), CONFIG).action === "origin",
  "a POST to the config path falls through to the origin",
);

// --- which paths are ours --------------------------------------------------
//
// An adapter uses this to decide whether to read the request body at all. Most
// of these runtimes can only read a body once, so a false positive here would
// consume a customer's own form upload and break their site.

const P = CONFIG.prefix;
ok(isCollectorPath(`/assets/js/${P}.js`, P), "the script path is ours");
ok(isCollectorPath(`/${P}/c`, P), "the config path is ours");
ok(isCollectorPath(`/${P}/e`, P), "the event path is ours");
ok(isCollectorPath(`/${P}/s`, P), "the sample path is ours");
for (const foreign of [
  "/",
  "/checkout",
  "/api/orders",
  `/${P}`,
  `/${P}/`,
  `/${P}/x`,
  `/${P}/e/extra`,
  `/prefix/e`,
  `/assets/js/other.js`,
  `/assets/js/${P}.js.map`,
]) {
  ok(!isCollectorPath(foreign, P), `not ours, so the body is never read: ${foreign}`);
}

// --- the event endpoint ----------------------------------------------------

const ePath = `/${CONFIG.prefix}/e`;

ok(
  decide(req({ path: ePath, method: "POST", bodyText: "{}" }), CONFIG).action === "reject",
  "a cross-origin event post is refused",
);
ok(
  (decide(req({ path: ePath, method: "POST", bodyText: "{}" }), CONFIG) as { status: number })
    .status === 403,
  "...with 403",
);
ok(decide(post(ePath, {}), CONFIG).action === "reject", "an event with no name is refused");
ok(
  decide(post(ePath, { event_name: "" }), CONFIG).action === "reject",
  "an empty event name is refused",
);
ok(
  decide(post(ePath, { event_name: 123 }), CONFIG).action === "reject",
  "a non-string event name is refused",
);
for (const bad of ["", "not json", "[]", '"a string"', "null"]) {
  ok(
    decide(
      req({
        path: ePath,
        method: "POST",
        bodyText: bad,
        headers: { "sec-fetch-site": "same-origin" },
      }),
      CONFIG,
    ).action === "reject",
    `a non-object body is refused: ${JSON.stringify(bad)}`,
  );
}

const accepted = decide(post(ePath, { event_name: "Lead" }), CONFIG);
ok(accepted.action === "accept", "a valid event is accepted");
ok(accepted.action === "accept" && accepted.status === 202, "...with 202");

// --- event shaping ---------------------------------------------------------

const shaped = buildEvent(
  {
    event_name: "Lead",
    event_id: "evt-1",
    url: "https://shop.example.com/thanks",
    referrer: "https://google.com",
    user_data: { email: "A@B.com", phone: "+1 555" },
    custom_data: { value: 10, currency: "USD" },
    consent: { marketing: true },
    // Must be ignored: the page does not get to claim these.
    client_ip: "9.9.9.9",
    gpc: false,
    gclid: "forged-by-the-page",
  },
  req({
    clientIp: "203.0.113.4",
    headers: {
      "sec-gpc": "1",
      "user-agent": "Mozilla/5.0",
      cookie: "_zc_gclid=real-gclid; _fbp=fbp-1; _zc_fbc=fbc-1; li_fat_id=li-1; __oppref=op-1",
    },
  }),
);

ok(shaped.event_name === "Lead", "event name survives");
ok(
  JSON.stringify(shaped.user_data) === '{"email":"A@B.com","phone":"+1 555"}',
  "user data is passed through unnormalised -- the router hashes it",
);
// The whole reason the collector exists rather than the page posting directly.
ok(shaped.client_ip === "203.0.113.4", "client ip comes from the platform, not the body");
ok(shaped.gpc === true, "GPC comes from the request header, not the body");
ok(shaped.gclid === "real-gclid", "the click id comes from the cookie, not the body");
ok(shaped.fbp === "fbp-1", "reads _fbp");
ok(shaped.fbc === "fbc-1", "falls back to _zc_fbc when _fbc is absent");
ok(shaped.li_fat_id === "li-1", "falls back to the Insight Tag's own li_fat_id");
ok(shaped.oppref === "op-1", "reads the ChatGPT click id");
ok(shaped.obref === null, "a cookie the pixel never wrote stays null");
ok(shaped.referrer === "https://google.com", "referrer survives");

const longish = buildEvent({ event_name: "x".repeat(500) }, req({}));
ok(
  typeof longish.event_name === "string" && longish.event_name.length === 100,
  "an overlong event name is clamped to 100",
);

// The browser script's version rides along on the event, because the collector
// cannot know which script it is serving: the script is a string in its config
// and the two are released separately.
const versioned = buildEvent({ event_name: "Lead", script_version: "1.2.3" }, req({}));
ok(versioned.script_version === "1.2.3", "the script version is forwarded");

const noVersion = buildEvent({ event_name: "Lead" }, req({}));
ok(
  noVersion.script_version === null,
  "a script that reports no version forwards null, not a guessed one",
);

// Clamped like every other page-supplied field. The router drops anything that
// is not SemVer, but the collector must not forward an unbounded string in the
// first place.
const longVersion = buildEvent({ event_name: "Lead", script_version: "9".repeat(200) }, req({}));
ok(
  typeof longVersion.script_version === "string" && longVersion.script_version.length === 20,
  "an overlong script version is clamped to 20",
);

// Meta's own pixel wins when both are present.
const bothFbc = buildEvent(
  { event_name: "Lead" },
  req({ headers: { cookie: "_fbc=meta-own; _zc_fbc=ours" } }),
);
ok(bothFbc.fbc === "meta-own", "Meta's own _fbc wins over ours");

// --- click-id cookies, set from the server ---------------------------------
//
// The point of these: Safari caps the lifetime of a cookie written through
// document.cookie, so the 90 days the page asks for is not 90 days. A
// Set-Cookie from the site's own origin is not capped that way, and only
// something in the request path can send one.

const landing = (query: string, cookieDomain: string | null = null) =>
  decide(req({ path: "/offers", query }), { ...CONFIG, cookieDomain });

{
  const d = landing("gclid=abc123") as { action: "origin"; setCookies: string[] };
  ok(d.action === "origin", "a landing page is still an origin decision");
  ok(d.setCookies.length === 1, "one click id gives one cookie");
  const c = d.setCookies[0]!;
  ok(c.startsWith("_zc_gclid=abc123;"), "the cookie carries the click id");
  ok(c.includes("Max-Age=7776000"), "90 days, as the page asked for");
  ok(c.includes("SameSite=Lax") && c.includes("Secure"), "scoped and secure");
  // Not HttpOnly: the script reads these back to fill hidden CRM fields.
  // Server-SET is what defeats the cap; server-only would break capture.
  ok(!c.includes("HttpOnly"), "readable by the page, which capture depends on");
  ok(!c.includes("Domain="), "host-only when no cookie domain is configured");
}

{
  const d = landing("gclid=abc123", ".example.com") as { setCookies: string[] };
  ok(d.setCookies[0]!.endsWith("; Domain=.example.com"), "honours the configured scope");
}

{
  const d = landing("fbclid=fb999") as { setCookies: string[] };
  // Meta matches on fbc, not the bare fbclid.
  ok(/^_zc_fbc=fb\.1\.\d+\.fb999;/.test(d.setCookies[0]!), "fbclid becomes fb.1.<click time>.<id>");
}

{
  const d = landing("utm_source=x&gclid=g1&li_fat_id=l1&oppref=o1") as { setCookies: string[] };
  ok(d.setCookies.length === 3, "every click id present is set, and nothing else");
  ok(
    d.setCookies.some((c) => c.startsWith("_zc_li_fat_id=l1")) &&
      d.setCookies.some((c) => c.startsWith("_zc_oppref=o1")),
    "LinkedIn and ChatGPT ids are read too",
  );
}

{
  const d = landing("") as { setCookies: string[] };
  ok(d.setCookies.length === 0, "an ordinary page sets nothing");
  const noMatch = landing("gclidx=abc&g=1") as { setCookies: string[] };
  ok(noMatch.setCookies.length === 0, "a parameter that merely starts the same is not a click id");
}

// HEADER INJECTION. The value comes off a URL anyone can construct and is
// about to be written into a response header on the customer's own domain. A
// CR or LF would end the header and begin another.
{
  const crlf = landing("gclid=a%0D%0ASet-Cookie:%20admin=1") as { setCookies: string[] };
  ok(crlf.setCookies.length === 0, "a percent-encoded CRLF is refused outright");

  const raw = landing("gclid=a\r\nSet-Cookie: admin=1") as { setCookies: string[] };
  ok(raw.setCookies.length === 0, "a literal CRLF is refused");

  const semi = landing("gclid=a;Domain=evil.example") as { setCookies: string[] };
  ok(semi.setCookies.length === 0, "a semicolon, which would add an attribute, is refused");

  const quoted = landing('gclid=a"b') as { setCookies: string[] };
  ok(quoted.setCookies.length === 0, "anything outside the allowlist is dropped, not cleaned");

  const long = landing("gclid=" + "a".repeat(600)) as { setCookies: string[] };
  ok(long.setCookies.length === 0, "an absurdly long value is refused");

  const pct = landing("gclid=a%2Bb") as { setCookies: string[] };
  ok(pct.setCookies.length === 1, "a normal percent-encoded value is kept as-is");
}

// --- streaming head injection ----------------------------------------------
//
// Used by every target without a real HTML rewriter. The dangerous case is a
// "</head>" split across a chunk boundary: a naive per-chunk search misses it
// and silently stops injecting on exactly the large pages where streaming
// matters, with nothing anywhere to say tracking had stopped.

const TAG = '<script src="/x.js" async></script>';

/** A response whose body arrives in chunks of exactly `size` bytes. */
function chunked(html: string, size: number, contentType = "text/html; charset=utf-8"): Response {
  const bytes = new TextEncoder().encode(html);
  let at = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": contentType, "Content-Length": String(bytes.length) },
  });
}

const PAGE = "<html><head><title>t</title></head><body>hello</body></html>";
const EXPECTED = PAGE.replace("</head>", TAG + "</head>");

// Every chunk size from 1 upwards walks the boundary through every offset,
// including straight through the middle of "</head>".
for (const size of [1, 2, 3, 5, 6, 7, 8, 13, 64, 4096]) {
  const out = await injectIntoHead(chunked(PAGE, size), TAG).text();
  ok(out === EXPECTED, `injects correctly at chunk size ${size}`);
}

ok(
  (await injectIntoHead(chunked(PAGE, 7), TAG).text()).split(TAG).length === 2,
  "injects exactly once",
);

const noHead = "<html><body>no head here</body></html>";
ok(
  (await injectIntoHead(chunked(noHead, 4), TAG).text()) === noHead,
  "a document with no head passes through unchanged",
);

const twoHeads = "<html><head></head><body><p></head></p></body></html>";
ok(
  (await injectIntoHead(chunked(twoHeads, 3), TAG).text()) ===
    twoHeads.replace("</head>", TAG + "</head>"),
  "only the first </head> is rewritten",
);

const png = injectIntoHead(chunked(PAGE, 8, "image/png"), TAG);
ok((await png.text()) === PAGE, "a non-HTML response is not touched");
ok(png.headers.get("Content-Length") !== null, "...and keeps its Content-Length");

// A stale Content-Length is longer than the body we now send, which truncates
// the page in the browser -- a blank site rather than a missing script.
ok(
  injectIntoHead(chunked(PAGE, 8), TAG).headers.get("Content-Length") === null,
  "Content-Length is dropped once the body has grown",
);
ok(
  injectIntoHead(chunked(PAGE, 8), TAG).headers.get("Content-Type") === "text/html; charset=utf-8",
  "other headers survive",
);

// Multi-byte characters must not be severed by the chunking.
const unicode = "<html><head></head><body>café — 日本語</body></html>";
ok(
  (await injectIntoHead(chunked(unicode, 3), TAG).text()) ===
    unicode.replace("</head>", TAG + "</head>"),
  "multi-byte characters survive chunking",
);

const empty = new Response(null, { headers: { "Content-Type": "text/html" } });
ok((await injectIntoHead(empty, TAG).text()) === "", "a body-less response is passed through");

console.log(`\n${checks - failures}/${checks} passed`);
if (failures) process.exit(1);
