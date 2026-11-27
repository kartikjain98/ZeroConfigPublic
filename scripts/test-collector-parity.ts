/**
 * Runs the OLD generated worker and the NEW core+adapter against the same
 * requests and asserts they answer identically.
 *
 *   node --experimental-strip-types scripts/test-collector-parity.ts
 *
 * The unit tests in test-collector-core.ts say the core does what I think the
 * worker does. This says the core does what the worker ACTUALLY does, which is
 * a different claim and the one that matters: the old worker is live on a
 * customer's domain, and the extraction is only safe if nothing observable
 * changed.
 *
 * Both are executed as real modules with a stubbed platform: a recording
 * `fetch`, a `ctx.waitUntil` that runs inline, and a minimal HTMLRewriter --
 * enough to compare status, headers, body and the outbound forward for every
 * path the collector handles.
 *
 * The reference side is collector/test/fixtures/legacy-cloudflare-worker.mjs:
 * the generated worker exactly as it was deployed before the core replaced it.
 * It is frozen on purpose. A fixture that tracked the source would agree with
 * every change, including the ones nobody meant to make.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PREFIX = "abcdef012345";
const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const SIGNATURE = "v1.1." + "a".repeat(64);
const COLLECTOR = "cloudflare/1.0.0";
const BACKEND = "https://example.supabase.co/functions/v1/zeroconfig-router";
const CLIENT_SCRIPT = "/* client script */";

/** The frozen pre-refactor worker, rendered with the same fixed values. */
function renderOldWorker(): string {
  return readFileSync(join(ROOT, "collector/test/fixtures/legacy-cloudflare-worker.mjs"), "utf8");
}

/**
 * The new collector, assembled exactly as the deployer assembles it.
 *
 * In this repository it reads the COMMITTED generated module rather than
 * collector/dist, because that module is what the edge function imports and
 * therefore what actually ships. A test that passed against the dist copy
 * while the committed one had drifted would be worse than no test.
 *
 * The public collector repository carries no supabase/ tree, so there it falls
 * back to collector/dist/cloudflare.js -- the same bytes, since the build
 * emits one `built` string to both, and the build's --check guards the pair.
 * Falling back rather than failing means someone auditing the published
 * collector can run the parity suite, which is the suite that most directly
 * answers "is this the code that was running before".
 */
function renderNewWorker(): string {
  const generated = join(ROOT, "supabase/functions/_shared/collector-cloudflare.generated.ts");
  let built: string;
  if (existsSync(generated)) {
    const module = readFileSync(generated, "utf8");
    const match = module.match(/^export const CLOUDFLARE_COLLECTOR: string = (".*");$/m);
    if (!match) throw new Error("could not read the collector source out of the generated module");
    built = JSON.parse(match[1]!) as string;
  } else {
    built = readFileSync(join(ROOT, "collector/dist/cloudflare.js"), "utf8");
  }

  const config = `const CONFIG = ${JSON.stringify({
    backendUrl: BACKEND,
    accountId: ACCOUNT,
    signature: SIGNATURE,
    collector: COLLECTOR,
    prefix: PREFIX,
    clientScript: CLIENT_SCRIPT,
  })};\n\n`;
  return config + built;
}

// --- the stubbed platform --------------------------------------------------

type Outbound = { url: string; headers: Record<string, string>; body: unknown };

let outbound: Outbound[] = [];
let injected: string[] = [];
/** What the stubbed origin returns for a pass-through request. */
let originContentType = "text/html; charset=utf-8";

const realFetch = globalThis.fetch;

function installStubs(backendStatus: number, backendBody: unknown): void {
  outbound = [];
  injected = [];

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url === BACKEND) {
      outbound.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "null")),
      });
      return new Response(JSON.stringify(backendBody), {
        status: backendStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
    // The customer's own origin.
    return new Response("<html><head></head><body>site</body></html>", {
      status: 200,
      headers: { "Content-Type": originContentType },
    });
  }) as typeof fetch;

  // Just enough to record what each implementation would inject.
  class RewriterStub {
    private handler: { element: (e: { append: (html: string) => void }) => void } | null = null;
    on(_selector: string, handler: { element: (e: { append: (html: string) => void }) => void }) {
      this.handler = handler;
      return this;
    }
    transform(response: Response) {
      this.handler?.element({ append: (html: string) => injected.push(html) });
      return response;
    }
  }
  (globalThis as Record<string, unknown>).HTMLRewriter = RewriterStub;
}

function restoreStubs(): void {
  globalThis.fetch = realFetch;
}

// --- the cases -------------------------------------------------------------

type Case = {
  name: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Backend behaviour for this case. */
  backendStatus?: number;
  backendBody?: unknown;
  originHtml?: boolean;
};

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

/** Named, because a declared difference asserts against this case by name. */
const LANDING_CASE = "landing page carrying a click id";

const CASES: Case[] = [
  { name: "serves the client script", path: `/assets/js/${PREFIX}.js` },
  // The biggest behavioural change from the frozen worker, and the reason the
  // declared difference below exists.
  { name: LANDING_CASE, path: "/offers?gclid=g-parity-1" },
  {
    name: "config relay, backend healthy",
    path: `/${PREFIX}/c`,
    backendBody: { bridges: [{ a: 1 }], selectors: [{ b: 2 }] },
  },
  { name: "config relay, backend 500", path: `/${PREFIX}/c`, backendStatus: 500, backendBody: {} },
  {
    name: "event accepted",
    path: `/${PREFIX}/e`,
    method: "POST",
    headers: {
      ...SAME_ORIGIN,
      "user-agent": "Mozilla/5.0",
      "cf-connecting-ip": "203.0.113.4",
      "sec-gpc": "1",
      cookie: "_zc_gclid=g1; _fbp=p1; _zc_fbc=c1; li_fat_id=l1; __oppref=o1; __obref=b1",
    },
    body: {
      event_name: "Lead",
      event_id: "evt-1",
      url: "https://shop.example.com/thanks",
      referrer: "https://google.com",
      user_data: { email: "a@b.com", phone: "+1555" },
      custom_data: { value: 10, currency: "USD" },
      consent: { marketing: true },
    },
  },
  {
    name: "event with every optional field absent",
    path: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: { event_name: "PageView" },
  },
  {
    name: "event with an overlong name",
    path: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: { event_name: "x".repeat(500) },
  },
  {
    name: "event cross-origin",
    path: `/${PREFIX}/e`,
    method: "POST",
    headers: { origin: "https://evil.example.com" },
    body: { event_name: "Lead" },
  },
  {
    name: "event with no origin headers at all",
    path: `/${PREFIX}/e`,
    method: "POST",
    body: { event_name: "Lead" },
  },
  {
    name: "event with no name",
    path: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: { url: "https://x.test" },
  },
  {
    name: "sample accepted",
    path: `/${PREFIX}/s`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: { origin: "https://vendor.test", payload: { ok: 1 }, page_url: "https://shop.test/p" },
  },
  {
    name: "sample without an origin field",
    path: `/${PREFIX}/s`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: { payload: {} },
  },
  {
    name: "sample cross-origin",
    path: `/${PREFIX}/s`,
    method: "POST",
    headers: { origin: "https://evil.example.com" },
    body: { origin: "https://vendor.test" },
  },
  { name: "passthrough, html origin", path: "/about", originHtml: true },
  { name: "passthrough, non-html origin", path: "/logo.png", originHtml: false },
  {
    name: "passthrough POST (body must survive)",
    path: "/checkout",
    method: "POST",
    body: { qty: 2 },
  },
  {
    name: "config path with POST",
    path: `/${PREFIX}/c`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: {},
  },
  { name: "event path with GET", path: `/${PREFIX}/e` },
  { name: "near-miss path", path: `/${PREFIX}/x` },
];

type Observed = {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  /** Every Set-Cookie on the response, in order. */
  setCookie: string[];
  body: string;
  outbound: Outbound[];
  injected: string[];
};

async function run(
  mod: { default: { fetch: (r: Request, env: unknown, ctx: unknown) => Promise<Response> } },
  c: Case,
): Promise<Observed> {
  originContentType = c.originHtml === false ? "image/png" : "text/html; charset=utf-8";
  installStubs(c.backendStatus ?? 200, c.backendBody ?? { bridges: [], selectors: [] });

  const init: RequestInit = { method: c.method ?? "GET", headers: c.headers ?? {} };
  if (c.body !== undefined && (c.method ?? "GET") === "POST") {
    init.body = JSON.stringify(c.body);
  }
  const request = new Request(`https://shop.example.com${c.path}`, init);

  // waitUntil runs inline so the forward is observable by the time we compare.
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };

  const res = await mod.default.fetch(request, {}, ctx);
  await Promise.allSettled(pending);

  const observed: Observed = {
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    // getSetCookie keeps them separate; a plain get() would join them with
    // commas and hide how many there are.
    setCookie: typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [],
    body: await res.text(),
    outbound: outbound.slice(),
    injected: injected.slice(),
  };
  restoreStubs();
  return observed;
}

/**
 * Differences from the legacy worker that were chosen, not accidents.
 *
 * The fixture is frozen, so an intentional change makes every affected case
 * diverge. Rather than editing the fixture -- which would make it agree with
 * whatever the code now does, including the parts nobody meant to change --
 * each deliberate difference is declared here, asserted positively, and then
 * removed before the rest of the response is compared.
 *
 * Adding an entry is the moment to be sure the change is wanted. Anything not
 * listed here still has to match exactly.
 */
const INTENTIONAL = [
  {
    what: "the forward declares the ingestion API version",
    why:
      "collectors are held by customers now, so the router has to be able to tell " +
      "which wire format a build speaks. The legacy worker sent no such header.",
    /** Checks the new behaviour, then normalises it away for the comparison. */
    reconcile(observed: Observed, isNew: boolean, caseName: string): string | null {
      let problem: string | null = null;
      for (const call of observed.outbound) {
        const headers = call.headers as Record<string, string>;
        const present = headers["X-ZeroConfig-Api"];
        if (isNew && present !== "1") {
          problem = `expected X-ZeroConfig-Api: 1 on the forward, got ${present ?? "nothing"}`;
        }
        if (!isNew && present !== undefined) {
          problem = "the frozen fixture should not send X-ZeroConfig-Api";
        }
        delete headers["X-ZeroConfig-Api"];
      }
      return problem;
    },
  },
  {
    what: "a landing page's click ids are set from the server",
    why:
      "a cookie written through document.cookie is capped to a few days by " +
      "Safari, so the 90 days the page asks for is not 90 days. The legacy " +
      "worker left this entirely to the page; the collector now sends a " +
      "Set-Cookie on the landing response, which is not capped that way and " +
      "which only something in the request path can do.",
    reconcile(observed: Observed, isNew: boolean, caseName: string): string | null {
      let problem: string | null = null;
      const ours = observed.setCookie.filter((c) => c.startsWith("_zc_"));
      // Asserted positively on the one case that lands with a click id.
      // Tolerating an absence instead would let the cookies stop being set
      // without a single test noticing -- which is the exact failure this
      // feature exists to make impossible.
      if (isNew && caseName === LANDING_CASE) {
        if (ours.length !== 1) {
          problem = `expected exactly one click-id cookie, got ${ours.length}`;
        } else if (!ours[0]!.startsWith("_zc_gclid=g-parity-1;")) {
          problem = `the cookie did not carry the click id: ${ours[0]}`;
        } else if (!ours[0]!.includes("Max-Age=7776000")) {
          problem = "the cookie was set without the 90-day lifetime";
        }
      }
      if (!isNew && ours.length > 0) {
        problem = "the frozen fixture should not set click-id cookies";
      }
      observed.setCookie = observed.setCookie.filter((c) => !c.startsWith("_zc_"));
      return problem;
    },
  },
  {
    what: "the forwarded event carries the browser script's version",
    why:
      "the script is a string inside the customer's config, released apart from " +
      "the collector, so a current collector can serve a months-old script. The " +
      "legacy worker forwarded no such field and that staleness was invisible.",
    reconcile(observed: Observed, isNew: boolean, caseName: string): string | null {
      let problem: string | null = null;
      for (const call of observed.outbound) {
        // The harness records the forwarded body already parsed, so this reads
        // the object rather than re-parsing a string.
        const body = call.body as { event?: Record<string, unknown> } | null;
        const event = body && typeof body === "object" ? body.event : undefined;
        if (!event) continue;
        const present = "script_version" in event;
        if (isNew && !present) {
          problem = "expected script_version on the forwarded event, and it was absent";
        }
        if (!isNew && present) {
          problem = "the frozen fixture should not forward script_version";
        }
        delete event.script_version;
      }
      return problem;
    },
  },
];

// --- compare ---------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "zc-parity-"));
const oldPath = join(dir, "old.mjs");
const newPath = join(dir, "new.mjs");
writeFileSync(oldPath, renderOldWorker());
writeFileSync(newPath, renderNewWorker());

const oldMod = await import(oldPath);
const newMod = await import(newPath);

console.log("collector parity: old generated worker vs new core + adapter\n");

let failures = 0;
for (const c of CASES) {
  const before = await run(oldMod, c);
  const after = await run(newMod, c);

  // Declared differences are verified and then normalised out, so the rest of
  // the response still has to match the legacy worker byte for byte.
  for (const difference of INTENTIONAL) {
    const oldProblem = difference.reconcile(before, false, c.name);
    const newProblem = difference.reconcile(after, true, c.name);
    const problem = oldProblem ?? newProblem;
    if (problem) {
      failures++;
      console.error(`  DIFF   ${c.name}\n    ${difference.what}: ${problem}`);
    }
  }

  const a = JSON.stringify(before, null, 1);
  const b = JSON.stringify(after, null, 1);
  if (a === b) {
    console.log(`  same   ${c.name}`);
    continue;
  }
  failures++;
  console.error(`  DIFF   ${c.name}`);
  console.error(`    old: ${a.replace(/\n\s*/g, " ")}`);
  console.error(`    new: ${b.replace(/\n\s*/g, " ")}`);
}

console.log(
  `\n${CASES.length - failures}/${CASES.length} identical, ` +
    `${INTENTIONAL.length} declared difference${INTENTIONAL.length === 1 ? "" : "s"}`,
);
for (const d of INTENTIONAL) console.log(`  declared: ${d.what}\n            ${d.why}`);
if (failures) process.exit(1);
