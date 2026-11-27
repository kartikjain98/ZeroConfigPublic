#!/usr/bin/env node
/**
 * Drives the nginx collector through a simulated njs environment.
 *
 *   node scripts/test-collector-nginx.mjs
 *
 * WHAT THIS DOES AND DOES NOT PROVE
 *
 * It proves the adapter's logic: that each decision produces the right status,
 * headers and body, that the forward carries the credential, that a dead
 * backend degrades to empty rules rather than an error, and that a request the
 * handler should not own is handed back to nginx.
 *
 * It does NOT prove the adapter runs under njs. The `r` object, `ngx.fetch`
 * and `r.internalRedirect` here are stand-ins written from njs's documented
 * surface, so a mistake about njs itself -- a property that is actually
 * undefined in js_content, a method with a different name -- would pass here
 * and fail on a real server. Only running it under nginx settles that, and
 * this machine has neither nginx nor Docker.
 *
 * It is still worth having: the Fastly target shipped a stream bug that a
 * harness exactly like this one caught before it reached anybody.
 */
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PREFIX = "abcdef012345";
const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const SIGNATURE = "v1.1." + "a".repeat(64);
const BACKEND = "https://example.supabase.co/functions/v1/zeroconfig-router";
const CLIENT_SCRIPT = "/* client script */";
const HOST = "shop.example.com";

// --- the simulated njs surface ---------------------------------------------

let outbound = [];
let backendBehaviour = { ok: true, body: { bridges: [], selectors: [{ a: 1 }] } };

globalThis.ngx = {
  fetch: async (url, options) => {
    outbound.push({ url, options });
    if (backendBehaviour.throws) throw new Error("no resolver configured");
    return {
      ok: backendBehaviour.ok,
      status: backendBehaviour.ok ? 200 : 502,
      json: async () => {
        if (backendBehaviour.badJson) throw new Error("not json");
        return backendBehaviour.body;
      },
      text: async () => JSON.stringify(backendBehaviour.body),
    };
  },
  log: () => {},
  INFO: 1,
};

/** An njs request object, as js_content receives it. */
function makeRequest({ uri, method = "GET", headers = {}, requestText, args = "" }) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const result = { status: null, body: null, headers: {}, redirectedTo: null };
  return {
    r: {
      uri,
      method,
      // njs looks up headersIn case-insensitively.
      headersIn: new Proxy(
        { Host: HOST, ...headers },
        {
          get: (target, prop) =>
            typeof prop === "string"
              ? (target[prop] ?? lower[prop.toLowerCase()] ?? (prop === "Host" ? HOST : undefined))
              : undefined,
        },
      ),
      headersOut: result.headers,
      requestText,
      // njs exposes nginx variables here. $args is the raw query string, and
      // is undefined rather than "" when the URL carries none -- which is why
      // the adapter reads it defensively.
      variables: { args: args || undefined },
      remoteAddress: "203.0.113.4",
      return(status, body) {
        result.status = status;
        result.body = body ?? null;
      },
      internalRedirect(where) {
        result.redirectedTo = where;
      },
    },
    result,
  };
}

// --- load the built collector ----------------------------------------------

const built = readFileSync(join(ROOT, "collector/dist/nginx.js"), "utf8");
const config = `const CONFIG = ${JSON.stringify({
  backendUrl: BACKEND,
  accountId: ACCOUNT,
  signature: SIGNATURE,
  collector: "nginx/1.0.0",
  prefix: PREFIX,
  clientScript: CLIENT_SCRIPT,
})};\n\n`;

const dir = mkdtempSync(join(tmpdir(), "zc-njs-"));
const modulePath = join(dir, "collector.mjs");
writeFileSync(modulePath, config + built);
const mod = await import(modulePath);
const handler = mod.default.handler;

// --- checks ----------------------------------------------------------------

let failures = 0;
let checks = 0;
function ok(condition, what, detail) {
  checks++;
  if (condition) return;
  failures++;
  console.error(`  FAIL  ${what}${detail ? `\n        ${detail}` : ""}`);
}

async function run(spec, behaviour) {
  outbound = [];
  backendBehaviour = behaviour ?? { ok: true, body: { bridges: [], selectors: [{ a: 1 }] } };
  const { r, result } = makeRequest(spec);
  await handler(r);
  return { result, outbound };
}

console.log("nginx collector, under a simulated njs\n");

const SAME = { "Sec-Fetch-Site": "same-origin" };

// The script.
{
  const { result } = await run({ uri: `/assets/js/${PREFIX}.js` });
  ok(result.status === 200, "serves the client script", `got ${result.status}`);
  ok(result.body === CLIENT_SCRIPT, "serves the script body verbatim");
  ok(
    result.headers["Cache-Control"] === "public, max-age=300",
    "the script is cached for 300s",
    result.headers["Cache-Control"],
  );
  ok(
    result.headers["Content-Type"] === "application/javascript; charset=utf-8",
    "the script has a javascript content type",
  );
  ok(!/v1\.|[0-9a-f]{64}/.test(result.body), "the credential is not in the script");
}

// Config relay.
{
  const { result, outbound: calls } = await run({ uri: `/${PREFIX}/c` });
  ok(result.status === 200, "config answers 200", `got ${result.status}`);
  ok(calls.length === 1, "config makes exactly one forward", `made ${calls.length}`);
  ok(calls[0]?.url === BACKEND, "the forward targets the ingestion endpoint");
  ok(
    calls[0]?.options.headers["X-ZeroConfig-Signature"] === SIGNATURE,
    "the forward carries the credential",
  );
  ok(
    calls[0]?.options.headers["X-ZeroConfig-Collector"] === "nginx/1.0.0",
    "the forward identifies the collector",
  );
  ok(JSON.parse(result.body).selectors.length === 1, "the account's rules are relayed back");
  ok(
    result.headers["Cache-Control"] === "public, max-age=60",
    "config is cached for 60s",
    result.headers["Cache-Control"],
  );
}

// A dead backend must degrade, not error. This is the case a missing resolver
// or trusted certificate produces, which is the likeliest nginx misconfiguration.
for (const [label, behaviour] of [
  ["throws (no resolver)", { throws: true }],
  ["returns 502", { ok: false, body: {} }],
  ["returns unparseable json", { ok: true, badJson: true, body: {} }],
]) {
  const { result } = await run({ uri: `/${PREFIX}/c` }, behaviour);
  ok(result.status === 200, `config still answers 200 when the backend ${label}`);
  ok(
    result.body === '{"bridges":[],"selectors":[]}',
    `config degrades to empty rules when the backend ${label}`,
    result.body,
  );
}

// Cross-origin refusals.
for (const [label, headers] of [
  ["foreign Origin", { Origin: "https://evil.example.com" }],
  ["no origin headers", {}],
  ["cross-site", { "Sec-Fetch-Site": "cross-site" }],
]) {
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers,
    requestText: JSON.stringify({ event_name: "Lead" }),
  });
  ok(result.status === 403, `refuses an event post: ${label}`, `got ${result.status}`);
  ok(calls.length === 0, `forwards nothing when refused: ${label}`);
}

// Matching Origin with no Sec-Fetch-Site: the path that needs the core's
// URL-free host parsing, since njs may provide no global URL.
{
  const { result } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: { Origin: `https://${HOST}` },
    requestText: JSON.stringify({ event_name: "Lead" }),
  });
  ok(
    result.status === 202,
    "accepts a matching Origin with no Sec-Fetch-Site",
    `got ${result.status}`,
  );
}

// A valid event.
{
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: { ...SAME, "Sec-GPC": "1", Cookie: "_zc_gclid=g1; _fbp=p1", "User-Agent": "UA" },
    requestText: JSON.stringify({ event_name: "Lead", url: "https://shop.example.com/t" }),
  });
  ok(result.status === 202, "accepts a valid event", `got ${result.status}`);
  const sent = JSON.parse(calls[0]?.options.body ?? "{}").event;
  ok(sent?.event_name === "Lead", "the event name is forwarded");
  ok(sent?.client_ip === "203.0.113.4", "the client IP comes from remoteAddress");
  ok(sent?.gpc === true, "Sec-GPC is forwarded");
  ok(sent?.gclid === "g1", "the click id is read from the cookie");
  ok(sent?.fbp === "p1", "the Meta browser id is read from the cookie");
  ok(sent?.user_agent === "UA", "the user agent is forwarded");
}

// Invalid bodies must be refused before anything is forwarded.
for (const [label, requestText] of [
  ["no event name", "{}"],
  ["malformed json", "not json"],
  ["a json array", "[]"],
  ["a missing body", undefined],
]) {
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME,
    requestText,
  });
  ok(result.status === 400, `refuses an event with ${label}`, `got ${result.status}`);
  ok(calls.length === 0, `forwards nothing for ${label}`);
}

// Samples.
{
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/s`,
    method: "POST",
    headers: SAME,
    requestText: JSON.stringify({ origin: "https://vendor.test", payload: { a: 1 } }),
  });
  ok(result.status === 202, "accepts a sample", `got ${result.status}`);
  ok(
    JSON.parse(calls[0]?.options.body ?? "{}").sample?.origin === "https://vendor.test",
    "the sample origin is forwarded",
  );

  const bad = await run({
    uri: `/${PREFIX}/s`,
    method: "POST",
    headers: SAME,
    requestText: "{}",
  });
  ok(bad.result.status === 400, "refuses a sample with no origin");
}

// Anything else is handed back to nginx rather than answered here.
for (const uri of ["/", "/checkout", `/${PREFIX}/x`, `/${PREFIX}`]) {
  const { result } = await run({ uri });
  ok(
    result.redirectedTo === "@zc_origin" && result.status === null,
    `hands ${uri} back to nginx instead of answering`,
    `status ${result.status}, redirect ${result.redirectedTo}`,
  );
}

// GET on a POST-only endpoint is not ours either.
{
  const { result } = await run({ uri: `/${PREFIX}/e` });
  ok(result.redirectedTo === "@zc_origin", "a GET on the event path is handed back to nginx");
}

console.log(`\n${checks - failures}/${checks} passed`);
console.log(
  "\nThis exercises the adapter's logic against a stand-in for njs. It does not\n" +
    "prove the adapter runs under njs; only nginx can, and this machine has neither\n" +
    "nginx nor Docker.",
);
if (failures) process.exit(1);
