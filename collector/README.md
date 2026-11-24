# The ZeroConfig collector

Written for: an engineer deploying or reviewing the collector, including a prospect's security team
reading it before anything is signed.

This is the part of ZeroConfig that runs on your infrastructure. It collects conversion events from
a path on your own domain and forwards them to ZeroConfig, which maps them to your ad platforms.

It is small, it has no dependencies, and it is all here. There is no build step that fetches
anything, and no minified blob — [`core/collector.ts`](core/collector.ts) is the whole decision
logic, around 400 lines including the comments explaining why each part is the way it is.

## What it does and does not do

**It does:** serve a script on your domain, receive events from that script, read click-id cookies
and the visitor's IP, and forward them signed.

**It does not:** make decisions about consent (your ingestion endpoint does, so one rule applies
everywhere), store anything, or send anything anywhere except the ZeroConfig ingestion endpoint.

**It never sees** your ad platform credentials. Those stay in ZeroConfig; the collector holds one
credential that authorises events for your account and nothing else.

## Platforms

| Target                                    | Adds the script tag for you | Verified               |
| ----------------------------------------- | --------------------------- | ---------------------- |
| [Cloudflare Workers](targets/cloudflare/) | yes, `HTMLRewriter`         | **live**               |
| [Fastly Compute](targets/fastly/)         | yes, streaming scan         | harness only           |
| [nginx + njs](targets/nginx/)             | yes, nginx `sub_filter`     | harness only           |
| [AWS Lambda@Edge](targets/lambda-edge/)   | **no** — see its README     | harness only           |
| [Akamai EdgeWorkers](targets/akamai/)     | possible, not advised       | **documentation only** |

"Harness only" means the adapter's logic is covered by tests but it has not run on that platform.
"Documentation only" means it was written from the vendor's docs and has not been run at all. Each
target's README says which it is in its first paragraph. Treat a first deployment as a test and run
the conformance check.

Something not on this list can still work. See [CONTRACT.md](CONTRACT.md): anything that can serve
a path on your domain and make an outbound call qualifies, and the conformance test is how you find
out rather than asking us.

## Deploying one

1. In ZeroConfig, open **Setup**, pick your platform, and press **Build my collector**. You get a
   `config.js` holding your account id, credential, path prefix, ingestion URL and the client
   script.
2. Concatenate `config.js` in front of `dist/<platform>.js`, in that order.
3. Follow the README in `targets/<platform>/` — each has its own prerequisites, and on Akamai and
   nginx those prerequisites fail _silently_ if missed.
4. Run the conformance test. Do not skip this.

```
node scripts/test-collector-conformance.mjs https://your-site.example
```

It never sends a conversion: every request it makes is either expected to be refused or carries a
body the collector rejects before forwarding, so it is safe against production. A test you cannot
run against production is a test nobody runs.

## Structure

```
core/collector.ts          all the logic, one file, no imports, no I/O
targets/<platform>/        a thin adapter per platform, plus its deploy manifest and README
dist/<platform>.js         the built collector you actually deploy
test/fixtures/             the pre-refactor Cloudflare worker, frozen as a parity reference
CONTRACT.md                what any collector must do
```

The core performs no I/O at all: `decide()` returns what should happen and the adapter does it.
That is not tidiness. It isolates the biggest real difference between these platforms — Cloudflare
has `ctx.waitUntil` and can answer the browser before the event is forwarded, while Fastly, njs and
Lambda@Edge have no equivalent and must either wait or lose the event. Expressed as a returned
intent, each adapter has to answer that honestly instead of one of them quietly dropping
conversions on a code path that reads as though it works.

## Building from source

```
node --experimental-strip-types scripts/build-collector.ts          # build every target
node --experimental-strip-types scripts/build-collector.ts --check  # fail if dist is stale
```

No bundler. The core is one file with no imports, so building is erasing the types with the
TypeScript compiler. `--check` exists because a committed artifact that drifted from its source
would mean the code you reviewed is not the code that shipped.

## Tests

```
node --experimental-strip-types scripts/test-collector-core.ts         # the core, 95 checks
node --experimental-strip-types scripts/test-collector-parity.ts       # vs the pre-refactor worker
node scripts/test-collector-nginx.mjs                                  # nginx, simulated njs
node scripts/test-collector-lambda-edge.mjs                            # CloudFront event shapes
```

The parity suite runs the collector and the Cloudflare worker that predates it against the same 18
request shapes and requires identical status, headers, body, forwarded payload and injected HTML.
Deliberate differences are declared in that file with a reason, and everything undeclared must
still match exactly.

## Reporting a problem

Include the `collector` value from your ZeroConfig **Server Logs** — it says which build produced
an event — and the output of the conformance test. Those two together usually identify the problem
without a round trip.
