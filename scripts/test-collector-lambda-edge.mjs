#!/usr/bin/env node
/**
 * Drives the Lambda@Edge collector through real CloudFront event payloads.
 *
 *   node scripts/test-collector-lambda-edge.mjs
 *
 * Closer to the real thing than the nginx harness: Lambda@Edge runs Node, so
 * the runtime here IS the runtime there. What is simulated is only the event
 * CloudFront passes in and the fetch the function makes out. A mistake about
 * the event's shape would still pass here and fail in production, so the
 * payloads below are written to match CloudFront's documented structure
 * exactly -- lowercase header keys holding {key, value} arrays, a base64 body
 * behind an inputTruncated flag, uri without a query string.
 *
 * The cases that matter most are the ones where this target differs from the
 * others: a body that is absent because "Include Body" was not enabled, and a
 * body that arrived truncated.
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

let outbound = [];
let backend = { ok: true, body: { bridges: [], selectors: [{ a: 1 }] } };

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  outbound.push({ url, options });
  if (backend.throws) throw new Error("network unreachable");
  return {
    ok: backend.ok,
    status: backend.ok ? 200 : 502,
    json: async () => {
      if (backend.badJson) throw new Error("not json");
      return backend.body;
    },
  };
};

/** A CloudFront viewer-request event, in its documented shape. */
function event({ uri, method = "GET", headers = {}, body, truncated = false, noBody = false }) {
  const cfHeaders = { host: [{ key: "Host", value: HOST }] };
  for (const [name, value] of Object.entries(headers)) {
    cfHeaders[name.toLowerCase()] = [{ key: name, value }];
  }
  const request = {
    clientIp: "203.0.113.4",
    method,
    uri,
    querystring: "",
    headers: cfHeaders,
  };
  if (!noBody && body !== undefined) {
    request.body = {
      inputTruncated: truncated,
      action: "read-only",
      encoding: "base64",
      data: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)).toString("base64"),
    };
  }
  return { Records: [{ cf: { request } }] };
}

const built = readFileSync(join(ROOT, "collector/dist/lambda-edge.js"), "utf8");
const config = `const CONFIG = ${JSON.stringify({
  backendUrl: BACKEND,
  accountId: ACCOUNT,
  signature: SIGNATURE,
  collector: "lambda-edge/1.0.0",
  prefix: PREFIX,
  clientScript: CLIENT_SCRIPT,
})};\n\n`;

const dir = mkdtempSync(join(tmpdir(), "zc-lambda-"));
const modulePath = join(dir, "collector.mjs");
writeFileSync(modulePath, config + built);
const { handler } = await import(modulePath);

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
  backend = behaviour ?? { ok: true, body: { bridges: [], selectors: [{ a: 1 }] } };
  const result = await handler(event(spec));
  return { result, outbound };
}

const header = (res, name) => res.headers?.[name]?.[0]?.value;

console.log("Lambda@Edge collector, against CloudFront event payloads\n");

const SAME = { "Sec-Fetch-Site": "same-origin" };

// The script.
{
  const { result } = await run({ uri: `/assets/js/${PREFIX}.js` });
  ok(result.status === "200", "serves the client script", `got ${result.status}`);
  ok(typeof result.status === "string", "status is a STRING, as CloudFront requires");
  ok(result.body === CLIENT_SCRIPT, "serves the script body verbatim");
  ok(result.bodyEncoding === "text", "declares a text body encoding");
  ok(header(result, "cache-control") === "public, max-age=300", "the script is cached for 300s");
  ok(
    header(result, "content-type") === "application/javascript; charset=utf-8",
    "the script has a javascript content type",
  );
  // The generated-response cap on a viewer-request trigger.
  ok(result.body.length < 40 * 1024, "the script fits CloudFront's 40 KB response cap");
}

// Config relay.
{
  const { result, outbound: calls } = await run({ uri: `/${PREFIX}/c` });
  ok(result.status === "200", "config answers 200");
  ok(calls.length === 1, "config makes exactly one forward");
  ok(
    calls[0]?.options.headers["X-ZeroConfig-Signature"] === SIGNATURE,
    "the forward is credentialed",
  );
  ok(
    calls[0]?.options.headers["X-ZeroConfig-Collector"] === "lambda-edge/1.0.0",
    "the forward identifies the collector",
  );
  ok(JSON.parse(result.body).selectors.length === 1, "the account's rules come back");
  ok(header(result, "cache-control") === "public, max-age=60", "config is cached for 60s");
}

for (const [label, behaviour] of [
  ["throws", { throws: true }],
  ["returns 502", { ok: false, body: {} }],
  ["returns unparseable json", { ok: true, badJson: true, body: {} }],
]) {
  const { result } = await run({ uri: `/${PREFIX}/c` }, behaviour);
  ok(result.status === "200", `config still answers when the backend ${label}`);
  ok(result.body === '{"bridges":[],"selectors":[]}', `degrades to empty rules when it ${label}`);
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
    body: { event_name: "Lead" },
  });
  ok(result.status === "403", `refuses an event post: ${label}`, `got ${result.status}`);
  ok(calls.length === 0, `forwards nothing when refused: ${label}`);
}

// A valid event.
{
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: {
      ...SAME,
      "Sec-GPC": "1",
      Cookie: "_zc_gclid=g1; _fbp=p1; __oppref=o1",
      "User-Agent": "UA",
    },
    body: { event_name: "Lead", url: "https://shop.example.com/t" },
  });
  ok(result.status === "202", "accepts a valid event", `got ${result.status}`);
  const sent = JSON.parse(calls[0]?.options.body ?? "{}").event;
  ok(sent?.event_name === "Lead", "the event name is forwarded");
  ok(sent?.client_ip === "203.0.113.4", "the client IP comes from CloudFront, already resolved");
  ok(sent?.gpc === true, "Sec-GPC is forwarded");
  ok(sent?.gclid === "g1", "the click id is read from the cookie");
  ok(sent?.oppref === "o1", "the ChatGPT click id is read from the cookie");
  ok(sent?.user_agent === "UA", "the user agent is forwarded");
}

// The two body cases unique to this platform. Both must refuse rather than
// forward something incomplete.
{
  const noBody = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME,
    body: { event_name: "Lead" },
    noBody: true,
  });
  ok(
    noBody.result.status === "400",
    'refuses when the body is absent ("Include Body" not enabled)',
    `got ${noBody.result.status}`,
  );
  ok(noBody.outbound.length === 0, "forwards nothing when the body is absent");

  const truncated = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME,
    body: { event_name: "Lead" },
    truncated: true,
  });
  ok(
    truncated.result.status === "400",
    "refuses a truncated body rather than parsing half an event",
    `got ${truncated.result.status}`,
  );
  ok(truncated.outbound.length === 0, "forwards nothing for a truncated body");
}

// Invalid bodies.
for (const [label, body] of [
  ["no event name", {}],
  ["malformed json", "not json"],
  ["a json array", "[]"],
]) {
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/e`,
    method: "POST",
    headers: SAME,
    body,
  });
  ok(result.status === "400", `refuses an event with ${label}`, `got ${result.status}`);
  ok(calls.length === 0, `forwards nothing for ${label}`);
}

// Samples.
{
  const { result, outbound: calls } = await run({
    uri: `/${PREFIX}/s`,
    method: "POST",
    headers: SAME,
    body: { origin: "https://vendor.test", payload: { a: 1 } },
  });
  ok(result.status === "202", "accepts a sample");
  ok(
    JSON.parse(calls[0]?.options.body ?? "{}").sample?.origin === "https://vendor.test",
    "the sample origin is forwarded",
  );
}

// Pass-through: the request object itself must come back, untouched.
for (const uri of ["/", "/checkout", `/${PREFIX}/x`, `/${PREFIX}`]) {
  const ev = event({ uri });
  const result = await handler(ev);
  ok(
    result === ev.Records[0].cf.request,
    `returns the request unchanged for ${uri}`,
    "CloudFront must receive the same object to proceed as if unattached",
  );
}

// A pass-through POST must not have its body disturbed.
{
  const ev = event({ uri: "/checkout", method: "POST", body: { qty: 2 } });
  const before = ev.Records[0].cf.request.body.data;
  const result = await handler(ev);
  ok(result === ev.Records[0].cf.request, "a pass-through POST returns the request");
  ok(result.body.data === before, "a pass-through POST body is left untouched");
}

globalThis.fetch = realFetch;

console.log(`\n${checks - failures}/${checks} passed`);
console.log(
  "\nLambda@Edge runs Node, so the runtime here matches production. What is\n" +
    "simulated is the CloudFront event and the outbound fetch.",
);
if (failures) process.exit(1);
