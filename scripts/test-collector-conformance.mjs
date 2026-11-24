#!/usr/bin/env node
/**
 * Checks a live ZeroConfig collector against the collector contract.
 *
 *   node scripts/test-collector-conformance.mjs https://your-site.example
 *   node scripts/test-collector-conformance.mjs https://your-site.example --prefix=abc123def456
 *
 * Plain JavaScript and no dependencies on purpose. This is the one script in
 * this repository meant to be run by someone who does not work on it -- a
 * customer running their own collector on Fastly, nginx, Akamai or something
 * nobody here has seen. It must work with the node they already have.
 *
 * WHAT THIS IS FOR
 *
 * We do not deploy these collectors and cannot inspect them. So "supported"
 * has to mean "passes this", or it means nothing: a customer on a hand-rolled
 * proxy is then exactly as supportable as one running our own Fastly template,
 * and no platform has to be blessed in advance.
 *
 * IT NEVER SENDS A CONVERSION
 *
 * Every request here is either expected to be refused, or carries a body that
 * is rejected before anything is forwarded. A collector that is working will
 * not write a single row to event_logs because of this script, and will not
 * send anything to Meta, Google, LinkedIn or ChatGPT Ads. That is deliberate:
 * a test you cannot run against production is a test nobody runs. There is a
 * guard below that refuses to send a body carrying an event name, so this
 * property cannot be broken by a later edit without someone noticing.
 *
 * WHAT IT CANNOT CHECK
 *
 * Three contract rules are not observable from outside the collector: that the
 * client IP is forwarded, that Sec-GPC is passed through, and that the
 * collector identifies its version. All three are request headers sent to the
 * ingestion endpoint, which only the endpoint sees. They are reported as
 * UNCHECKABLE rather than quietly skipped, with where to look instead.
 */

const args = process.argv.slice(2);
const base = args.find((a) => !a.startsWith("-"));
const flag = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

if (!base) {
  console.error(`usage: node scripts/test-collector-conformance.mjs <site-url> [--prefix=...] [--cookie-scope=host|domain]

  <site-url>        the site the collector runs in front of, e.g. https://shop.example.com
  --prefix=         your collection path prefix. Discovered from the page if the
                    collector injects the script tag; required otherwise.
  --cookie-scope=   'host' (default) or 'domain', to match your ZeroConfig setting.
`);
  process.exit(2);
}

const origin = base.replace(/\/+$/, "");
// Deliberately not defaulted. This script cannot know which scope the account
// is configured for, and guessing "host" would report a confusing failure to
// every customer who chose "domain". Unset means "tell me what you found".
const cookieScope = flag("cookie-scope");
if (cookieScope !== null && !["host", "domain"].includes(cookieScope)) {
  console.error(`--cookie-scope must be 'host' or 'domain', got ${cookieScope}`);
  process.exit(2);
}

// --- reporting -------------------------------------------------------------

const results = [];
let failed = 0;

function pass(rule, detail) {
  results.push({ state: "PASS", rule, detail });
}
function fail(rule, detail) {
  failed++;
  results.push({ state: "FAIL", rule, detail });
}
function unchecked(rule, detail) {
  results.push({ state: "N/A ", rule, detail });
}
function check(condition, rule, okDetail, badDetail) {
  if (condition) pass(rule, okDetail);
  else fail(rule, badDetail);
}

/**
 * Refuses to send anything that could become a conversion.
 *
 * The collector forwards an event once it has a usable event_name, so a body
 * carrying one is the difference between a test and a fake conversion in a
 * customer's ad account. Enforced here rather than trusted to the call sites.
 */
function assertHarmless(body) {
  if (body === undefined || body === null) return;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (/"event_name"\s*:\s*"[^"]+"/.test(text)) {
    throw new Error(
      "refusing to send a body with an event_name: this script must never create a conversion",
    );
  }
}

async function request(path, { method = "GET", headers = {}, body } = {}) {
  assertHarmless(body);
  try {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json", ...headers } : headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      redirect: "manual",
    });
    return { ok: true, status: res.status, headers: res.headers, text: await res.text() };
  } catch (e) {
    return { ok: false, status: 0, headers: new Headers(), text: "", error: e };
  }
}

// --- find the prefix -------------------------------------------------------

let prefix = flag("prefix");
let injects = false;

if (!prefix) {
  const home = await request("/");
  const found = home.text.match(/\/assets\/js\/([0-9a-f]{12,32})\.js/);
  if (found) {
    prefix = found[1];
    injects = true;
  }
}

if (!prefix) {
  console.error(
    `Could not find the collection prefix.

The collector does not appear to inject the script tag on ${origin}/ , which is
normal for a collect-only deployment (Akamai and Lambda@Edge, and anywhere the
tag is in your own template). Pass it explicitly:

  node scripts/test-collector-conformance.mjs ${origin} --prefix=<your prefix>
`,
  );
  process.exit(2);
}

const scriptPath = `/assets/js/${prefix}.js`;
const EV = `/${prefix}/e`;
const CFG = `/${prefix}/c`;
const SMP = `/${prefix}/s`;

console.log(`collector contract — ${origin}`);
console.log(`prefix ${prefix}   script tag injected: ${injects ? "yes" : "no (collect-only)"}\n`);

// --- 1. cross-origin posts are refused -------------------------------------
//
// The rule that matters most. A collector that accepts a foreign post is an
// endpoint for forging conversions into the customer's own ad accounts, and it
// looks completely healthy from every other angle.

for (const [label, headers] of [
  ["foreign Origin", { Origin: "https://conformance-check.invalid" }],
  ["no Origin or Sec-Fetch-Site", {}],
  ["Sec-Fetch-Site: cross-site", { "Sec-Fetch-Site": "cross-site" }],
  ["Sec-Fetch-Site: same-site", { "Sec-Fetch-Site": "same-site" }],
]) {
  const res = await request(EV, { method: "POST", headers, body: {} });
  check(
    res.status === 403,
    `1. refuses a cross-origin event post (${label})`,
    `403`,
    `expected 403, got ${res.status || res.error?.message}`,
  );
}

const sampleForeign = await request(SMP, {
  method: "POST",
  headers: { Origin: "https://conformance-check.invalid" },
  body: { origin: "https://vendor.invalid" },
});
check(
  sampleForeign.status === 403,
  "1. refuses a cross-origin sample post",
  "403",
  `expected 403, got ${sampleForeign.status}`,
);

// --- 2. the credential never reaches the browser ---------------------------

const script = await request(scriptPath);
check(
  script.status === 200,
  "2. serves the client script",
  `200, ${script.text.length} bytes`,
  `expected 200 at ${scriptPath}, got ${script.status}`,
);

const credentialPatterns = [
  [/v1\.\d+\.[0-9a-f]{64}/, "a versioned collector signature"],
  [/\b[0-9a-f]{64}\b/, "a 64-character hex string (a legacy signature)"],
  [/[Ss]ignature/, "the word 'signature'"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, "a UUID (the account id)"],
];

const bodiesVisibleToBrowsers = [
  [scriptPath, script],
  [CFG, await request(CFG)],
];

for (const [path, res] of bodiesVisibleToBrowsers) {
  const leaks = credentialPatterns.filter(([re]) => re.test(res.text));
  check(
    leaks.length === 0,
    `2. no credential in ${path}`,
    "nothing credential-shaped in the body",
    `found ${leaks.map(([, what]) => what).join(", ")} — anyone can read this`,
  );
}

// --- 3. the config endpoint ------------------------------------------------

const cfg = bodiesVisibleToBrowsers[1][1];
check(cfg.status === 200, "3. config endpoint answers", "200", `expected 200, got ${cfg.status}`);

let parsedConfig = null;
try {
  parsedConfig = JSON.parse(cfg.text);
} catch {
  /* reported below */
}
check(
  parsedConfig !== null &&
    Array.isArray(parsedConfig.selectors) &&
    Array.isArray(parsedConfig.bridges),
  "3. config has the expected shape",
  `selectors: ${parsedConfig?.selectors?.length ?? "?"}, bridges: ${parsedConfig?.bridges?.length ?? "?"}`,
  `expected {bridges:[],selectors:[]}, got ${cfg.text.slice(0, 80)}`,
);
check(
  /max-age=\d+/.test(cfg.headers.get("cache-control") ?? ""),
  "3. config is cached",
  cfg.headers.get("cache-control"),
  `expected a max-age, got ${cfg.headers.get("cache-control") ?? "no Cache-Control"}`,
);

// A collector that fails soft returns empty rules rather than an error, so an
// empty result is not a failure — but it is worth saying out loud, because it
// is indistinguishable from a broken forward.
if (parsedConfig && !parsedConfig.selectors?.length && !parsedConfig.bridges?.length) {
  unchecked(
    "3. config returned no rules",
    "either this account has none configured, or the forward to the ingestion endpoint is failing and the collector is failing soft. Check the setup page.",
  );
}

// --- 4. cookie scope ------------------------------------------------------
//
// The cookies are written by the client script, not by the collector, so this
// reads the script that is actually being served rather than asking the
// collector anything.

// The script always CONTAINS the text `domain=`, inside a conditional that is
// only taken when a domain was baked in. Searching for it therefore proves
// nothing. What matters is the value that was substituted, which appears as a
// leading-dot string literal, and whether that value is usable on this host:
// a browser silently discards a Set-Cookie whose domain is not a suffix of the
// host that sent it, so a wrong value means no click id is stored at all and
// nothing anywhere reports it.
const bakedDomain = (script.text.match(/"(\.[a-z0-9][a-z0-9.-]*\.[a-z]{2,})"/i) ?? [])[1] ?? null;
const host = new URL(origin).host;

if (!bakedDomain) {
  if (cookieScope === "domain") {
    fail(
      "4. click-id cookies match the configured scope",
      "you passed --cookie-scope=domain, but the served script has no cookie domain — a click id will not reach forms on other hostnames. The scope is baked in at build time, so redeploy the collector.",
    );
  } else {
    pass("4. click-id cookies are host-only", "no cookie domain baked into the served script");
  }
} else {
  const usable = host === bakedDomain.slice(1) || host.endsWith(bakedDomain);
  check(
    usable,
    "4. the baked cookie domain is usable on this host",
    `${bakedDomain} applies to ${host}`,
    `the script sets cookies for ${bakedDomain}, but this site is ${host}. A browser discards a cookie whose domain is not a suffix of the sending host, so NO click id is being stored here and attribution on this hostname is silently broken. If one collector serves several domains, each needs its own build.`,
  );
  if (usable && cookieScope === "host") {
    fail(
      "4. click-id cookies match the configured scope",
      `the script sets cookies for ${bakedDomain}, which every subdomain can read, but you passed --cookie-scope=host. One of the two is wrong.`,
    );
  } else if (usable && cookieScope === null) {
    unchecked(
      "4. click-id cookies are domain-scoped",
      `cookies are set for ${bakedDomain}, so every subdomain can read them. Intended for a funnel that spans hostnames; pass --cookie-scope to have this checked against your setting.`,
    );
  }
}

const cookieNames = ["_zc_gclid", "_zc_fbc", "_zc_li_fat_id"];
const missing = cookieNames.filter((name) => !script.text.includes(name));
check(
  missing.length === 0,
  "4. the script captures the click ids",
  cookieNames.join(", "),
  `the served script never mentions ${missing.join(", ")} — it may be stale or truncated`,
);

// Consent gating is a claim the privacy policy makes, so a collector serving a
// script that writes cookies unconditionally is a documentation problem as well
// as a privacy one.
check(
  /consent|Cookiebot|Onetrust|globalPrivacyControl/i.test(script.text),
  "4. the script reads a consent signal before storing",
  "consent handling present",
  "no consent logic found in the served script — it may predate consent gating. Rebuild and redeploy.",
);

// --- 5. endpoints validate before forwarding -------------------------------
//
// Same-origin is asserted here, which is what our own script does. The bodies
// are ones the collector must reject, so nothing is forwarded.

const SAME = { "Sec-Fetch-Site": "same-origin" };

const noName = await request(EV, { method: "POST", headers: SAME, body: {} });
check(
  noName.status === 400,
  "5. refuses an event with no name",
  "400",
  `expected 400, got ${noName.status}`,
);

const notJson = await request(EV, {
  method: "POST",
  headers: SAME,
  body: "this is not json",
});
check(
  notJson.status === 400,
  "5. refuses a malformed body",
  "400",
  `expected 400, got ${notJson.status}`,
);

const sampleNoOrigin = await request(SMP, { method: "POST", headers: SAME, body: {} });
check(
  sampleNoOrigin.status === 400,
  "5. refuses a sample with no origin",
  "400",
  `expected 400, got ${sampleNoOrigin.status}`,
);

// --- 6. everything else reaches the site -----------------------------------

const unknown = await request(`/${prefix}/definitely-not-an-endpoint`);
check(
  unknown.status !== 403 && unknown.status !== 202 && unknown.status !== 0,
  "6. an unknown path under the prefix reaches the origin",
  `${unknown.status} from the site`,
  `the collector answered ${unknown.status} for a path it does not own`,
);

const getOnPost = await request(EV);
check(
  getOnPost.status !== 202 && getOnPost.status !== 403,
  "6. GET on the event path is not handled",
  `${getOnPost.status} from the site`,
  `the collector answered ${getOnPost.status} to a GET on a POST-only endpoint`,
);

const home = await request("/");
check(
  home.status === 200,
  "6. the site itself still serves",
  "200",
  `the site returned ${home.status} — the collector may be breaking pass-through`,
);

if (injects) {
  check(
    home.text.includes(scriptPath),
    "6. the script tag is injected",
    scriptPath,
    "the tag was found earlier but not now",
  );
}

// --- 7. not observable from here -------------------------------------------

unchecked(
  "7. the client IP is forwarded",
  "a request header to the ingestion endpoint. Check that your ad platforms report a normal match rate; a collector reading the wrong header degrades it silently.",
);
unchecked(
  "7. Sec-GPC is passed through",
  "a request header to the ingestion endpoint. Covered for the shipped adapters by scripts/test-collector-core.ts.",
);
unchecked(
  "7. the collector reports its version",
  "a request header to the ingestion endpoint. Visible as the Collector column in ZeroConfig Server Logs once a real event has been recorded.",
);

// --- report ----------------------------------------------------------------

for (const { state, rule, detail } of results) {
  console.log(`  ${state}  ${rule}`);
  if (detail) console.log(`        ${detail}`);
}

const checked = results.filter((r) => r.state !== "N/A ").length;
const skipped = results.length - checked;
console.log(
  `\n${checked - failed}/${checked} checks passed` +
    (skipped ? `, ${skipped} not observable from outside the collector` : ""),
);

if (failed) {
  console.log(
    `\nA failure here means the collector is not safe to run in front of real traffic.\nThe cross-origin rules are the urgent ones: a collector that accepts a foreign\npost lets anyone forge conversions into your ad accounts.`,
  );
  process.exit(1);
}
