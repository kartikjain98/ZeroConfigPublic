# ZeroConfig collector for Fastly Compute

Written for: an engineer who runs the Fastly service in front of the site being tracked.

This runs the ZeroConfig collector on your own Fastly service, in your own account. Nothing in
here reaches out to ZeroConfig except the event forward, and the whole source is in this
repository — there is no build step that fetches anything.

## What it does

Three endpoints under a path prefix that is unique to your account, plus pass-through for
everything else:

| Path                     | Method | Purpose                                                 |
| ------------------------ | ------ | ------------------------------------------------------- |
| `/assets/js/<prefix>.js` | GET    | Serves the browser script                               |
| `/<prefix>/c`            | GET    | Fetches your capture rules, cached 60s                  |
| `/<prefix>/e`            | POST   | Receives an event and forwards it, signed               |
| `/<prefix>/s`            | POST   | Receives a vendor message while listen mode is on       |
| anything else            | any    | Your origin, with the script tag injected into `<head>` |

The script tag is injected for you, so no template change is needed.

## Setup

1. **Get your four values** from the ZeroConfig setup page. You need the account id, the
   collector credential, the path prefix, and the router URL.

2. **Write `config.js`.** Anywhere convenient — it is a scratch file, and the next step is
   what consumes it.

   ```js
   const CONFIG = {
     backendUrl: "https://<project>.supabase.co/functions/v1/zeroconfig-router",
     accountId: "<your account id>",
     signature: "<your collector credential>",
     collector: "fastly/1.0.0",
     prefix: "<your path prefix>",
     clientScript: "<the browser script, as a string>",
   };
   ```

   Make a copy of `collector/dist/fastly.js` named `collector.js`, and paste the entire contents of
   `config.js` at the very top of that copy, above everything already there. Your settings have to
   come first: the collector expects `CONFIG` to exist by the time it runs.

   Leave `collector/dist/fastly.js` as it came. The update check compares it against the published
   release, so a copy carrying your settings reads as a file you have edited and will not be
   updated over.

   One command, if you prefer that to an editor:

   ```
   cat config.js collector/dist/fastly.js > collector.js
   ```

3. **Declare both backends**, named exactly `origin` and `zeroconfig_router`. `fastly.toml` in
   this directory does that. Fastly refuses an outbound request to a backend it does not know, so
   a missing `zeroconfig_router` means events are silently never forwarded.

   Replace `__INGESTION_HOST__` in `fastly.toml` (it appears twice) with the host from the
   `backendUrl` in your `config.js` — the hostname only, no scheme and no path. Left as the
   placeholder it resolves to nothing, and that failure is silent: pages serve normally, the
   conformance test still passes everything it can observe from outside, and no event is ever
   forwarded.

4. **Publish**: `fastly compute publish`

5. **Verify**: run the conformance test against the live service.

   ```
   node scripts/test-collector-conformance.mjs https://your-site.example
   ```

   It checks the things that are dangerous to get wrong rather than the things that are easy to
   see. Do not skip it.

## Click-id cookies and Safari's cap

Safari caps the lifetime of a cookie written through `document.cookie` to a few days, so the 90-day
cookie the browser script asks for is not a 90-day cookie. Attribution for anything with a sales
cycle longer than that quietly degrades, with nothing reporting it.

**On this platform the collector handles it.** The collector sets them on the origin response, so Safari's cap on page-written cookies does not apply.

A `Set-Cookie` from the site's own origin is not capped, and being in the request path is the only way to send one — which is what a collector can do and a tag cannot.

## Keep the credential out of the browser

`signature` must never appear in anything a browser can fetch. It is what authorises events for
your account, and anyone holding it can post conversions that look like yours. It belongs in the
service config only — never in the client script, never in a public repository, never in a
response body. The conformance test checks this.

## Two honest differences from the Cloudflare collector

**Events are forwarded before the browser is answered.** Fastly runs a request to completion and
tears the instance down, with no `waitUntil` equivalent, so a forward that was started but not
awaited may never leave. This adapter awaits it. The visitor's beacon therefore waits for a round
trip to the ingestion endpoint — a slower beacon, in exchange for not losing conversions.

**HTML injection is a string scan, not a parser.** Fastly has no `HTMLRewriter`, so the collector
finds the first `</head>` as the response streams and inserts the tag before it. It handles a tag
split across chunk boundaries, and it leaves a document with no `<head>` untouched. What it does
not do is understand markup: a literal `</head>` inside a comment or a script string would match
first. If that describes your pages, put the tag in your template and the collector will leave the
HTML alone.

## Staying up to date

Dependabot cannot help here: a collector you deployed from a file is not a dependency of anything,
and a fork is not an ecosystem it tracks. So the check ships with the collector.

```
node update-collector.mjs --target=fastly            # check
node update-collector.mjs --target=fastly --write    # download the new build
```

**Two versions, released separately.** The collector is this repository's build; the browser script
it serves is a string inside your `config.js`, which we cannot rebuild for you. So a current
collector can be serving a months-old script. Pass `--config=` and the check reports both:

```
node update-collector.mjs --target=fastly --config=config.js
```

A stale script is fixed in ZeroConfig, not here — **Setup**, then **Build my collector**, which
gives you a new `config.js` carrying the current script. The collector file itself does not change.

`collector/update-check.yml` is a workflow to copy into your own repository. It runs weekly and
opens a pull request carrying the new build, so the change goes through whatever review you already
have. Your config file is never touched.

It verifies the download against a published hash before writing, and refuses to overwrite a
collector file you have edited yourself rather than discarding your changes.

**The collector never updates itself.** It could not without holding credentials for your
platform — which is the thing self-hosting exists to avoid — and it would mean we could change code
running in front of your traffic without you seeing it. An update is always something you apply.

### Applying it on this platform

Pull a new tag, rebuild, publish. The collector reports its version on every forward, so
`collector` in your ZeroConfig Server Logs tells you which build is actually running — worth
checking after an update, since a publish that did not take looks identical from the outside.
