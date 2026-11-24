# ZeroConfig collector

The part of [ZeroConfig](https://zer0config.com) that runs on **your** infrastructure. It serves a
small script from a path on your own domain, receives conversion events from it, and forwards them
signed to the ZeroConfig ingestion endpoint, which maps them to your ad platforms.

Source-available under the [Elastic License 2.0](LICENSE) — run it yourself, including in
production; don't resell it as a service. [More on that below.](#what-you-can-do-with-this)

## Deploy it

**On Cloudflare, you don't have to do any of this.** Open **Setup** in ZeroConfig, connect
Cloudflare, pick your domain, press deploy. That path is one click and this repository is then
something to read, not something to run.

For every other platform, four steps. **If this reads like someone else's job, it is** — these
steps are for whoever manages your CDN or web server. Send them this page; the only part that needs
you is step 2, which happens in ZeroConfig.

**1. Pick your platform and open its README.** Each one has its own prerequisites, and on Akamai
and nginx those prerequisites fail _silently_ when missed — so read the whole page before starting,
not step by step.

| Target                                              | Adds the script tag for you           | Verified               |
| --------------------------------------------------- | ------------------------------------- | ---------------------- |
| [Cloudflare Workers](collector/targets/cloudflare/) | yes, `HTMLRewriter`                   | **live**               |
| [Fastly Compute](collector/targets/fastly/)         | yes, streaming scan                   | harness only           |
| [nginx + njs](collector/targets/nginx/)             | yes, nginx `sub_filter`               | harness only           |
| [AWS Lambda@Edge](collector/targets/lambda-edge/)   | **no** — add the tag to your template | harness only           |
| [Akamai EdgeWorkers](collector/targets/akamai/)     | possible, not advised                 | **documentation only** |

**2. Get your config.** In ZeroConfig, **Setup → Build my collector** gives you a `config.js`
holding your account id, collector credential, path prefix, ingestion URL and the browser script.

**3. Paste your settings at the top of the collector file.**

Make a copy of `collector/dist/<platform>.js` — your platform's README says what to name it. That
copy is the file you deploy.

Open the copy in any text editor, paste the entire contents of `config.js` at the very top, above
everything that is already there, and save. That is the whole step. Nothing else in the file
changes, and nothing gets pasted anywhere further down.

```js
const CONFIG = { ... };   // ← your config.js, pasted in at the top

// everything that was already in the file, untouched, below it
```

**Keep the original `collector/dist/<platform>.js` as it came.** The update check compares that
file against the published release, so a copy with your settings pasted in looks like a file you
have edited, and it will refuse to update it rather than overwrite your work.

**The order matters.** Your settings have to be above the collector, because the collector expects
`CONFIG` to exist by the time it runs. Pasted at the bottom, the deploy fails immediately and
loudly — which is better than it appearing to work and collecting nothing.

If you would rather do this in one command than in an editor:

```
cat config.js collector/dist/fastly.js > collector.js
```

Then deploy that one file the way your platform's README describes.

**4. Verify, before it takes real traffic:**

```
node scripts/test-collector-conformance.mjs https://your-site.example
```

This is not optional. It checks what is dangerous to get wrong rather than what is easy to see —
the first thing it tries is forging a cross-origin event, because a collector that accepts one is
an endpoint anyone can use to write conversions into your ad accounts.

It never sends a conversion itself: every request is either expected to be refused, or carries a
body the collector rejects before forwarding anything. So it is safe against production — and a
test you can't run against production is a test nobody runs.

## Verified means different things per target

"Live" means it is running on production traffic today. "Harness only" means the adapter's logic is
covered by tests but has not run on that platform. "Documentation only" means it was written from
the vendor's docs and has not been run at all. Each README says which, in its first paragraph.
Treat a first deployment as a test.

**A platform not in that table can still work.** We don't deploy these collectors and can't inspect
them, so "supported" has to mean _passes the conformance test_ — otherwise it means nothing, and a
hand-rolled Varnish or an in-house Go proxy would be turned away for no reason. The contract is
[`collector/CONTRACT.md`](collector/CONTRACT.md): anything that can serve a path on your domain and
make an outbound call qualifies, and the test is how you find out instead of asking us.

## What it does not do

- It **never sees your ad platform credentials.** Those stay in ZeroConfig. The collector holds one
  credential that authorises events for your account and nothing else.
- It **stores nothing** and sends nothing anywhere except the ZeroConfig ingestion endpoint.
- It **decides nothing about consent.** The ingestion endpoint does, so one rule applies across
  every platform rather than five copies drifting apart.
- It **never updates itself.** That would require credentials for your CDN — the thing self-hosting
  exists to avoid — and would let us change code running in front of your traffic without you
  seeing it. [`collector/update-collector.mjs`](collector/update-collector.mjs) checks for a new
  release and, with `--write`, writes a file in your repository and stops.

## Your credential is not in here

The `config.js` from step 2 carries the credential that authorises events for your account. Anyone
holding it can post conversions that look like yours. It belongs in your deployment and nowhere
else — never in the client script, never in a response body, never committed here. `.gitignore`
excludes `config.js` for that reason, and the conformance test checks it is not reachable from a
browser.

## What you can do with this

It is published so it can be read before it is trusted — by your engineers, and by a security
review that is entitled to see what you are about to put in front of your traffic. The whole
decision logic is [`collector/core/collector.ts`](collector/core/collector.ts), comments included.
No build step fetches anything, there are no dependencies, and nothing is minified.

**Elastic License 2.0.** Read it, audit it, fork it, change it, and run it in production on your own
infrastructure — including in front of your own customers' traffic. The one thing ELv2 forbids is
offering this software to third parties as a hosted or managed service giving them access to a
substantial set of its functionality. Run it for yourself; don't resell it as a service.

That isn't open source, and we would rather say so than claim a label that doesn't apply.

## Building and testing

```
npm run build      # rebuild collector/dist from the core and the adapters
npm run check      # fail if collector/dist has drifted from its source
npm test           # core, parity, nginx, Lambda@Edge
```

`npm run check` exists because a committed artifact that had drifted from its source would mean the
code you reviewed is not the code that shipped.

The parity suite runs the current core and the Cloudflare worker that predates it against the same
18 request shapes and requires identical status, headers, body, forwarded payload and injected
HTML — so "we rewrote the thing in front of your traffic" is a claim you can check rather than
accept.

## Reporting a problem

Include the `collector` value from your ZeroConfig **Server Logs** — it says which build produced an
event — and the output of the conformance test. Those two together usually identify the problem
without a round trip.
