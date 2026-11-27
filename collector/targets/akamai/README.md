# ZeroConfig collector for Akamai EdgeWorkers

Written for: an engineer with Property Manager access on the Akamai property that serves the site.

> **Not verified against a live property.** Every other collector in this repository has been run
> end to end. This one is written from Akamai's documentation and passes the shared conformance
> suite only in so far as that suite can be run without an Akamai account. Treat the first
> deployment as a test, and run the conformance check before pointing real traffic at it.

## Two prerequisites that are not optional

Akamai is the most constrained of the supported platforms, and both of these fail **silently** —
nothing in the EdgeWorker logs says "you forgot the Property Manager rule", the events simply never
arrive.

### 1. An ingest path on your own domain

> A subrequest must target a domain served by Akamai. Without an associated delivery product the
> subrequest fails with a 400.

So the EdgeWorker **cannot call the ZeroConfig endpoint directly.** You add a Property Manager rule
that forwards one path on your own domain to the ingestion host, and the collector calls that
relative path instead:

|                     |                                                                     |
| ------------------- | ------------------------------------------------------------------- |
| Path match          | `/<prefix>/__zc-ingest`                                             |
| Behaviour           | Origin Server → the host from the ingestion URL in your `config.js` |
| Forward Host Header | Origin hostname                                                     |
| Caching             | No store                                                            |
| EdgeWorker          | **Off** for this rule                                               |

Then set `backendUrl` in your config to that path — relative, not absolute:

```js
backendUrl: "/<your prefix>/__zc-ingest/functions/v1/zeroconfig-router",
```

Leaving the EdgeWorker **off** for that rule matters: it is what stops the collector's own forward
being handled by the collector.

### 2. responseProvider enabled on the collector paths

A request body can be read **only** in `responseProvider` — Akamai documents `request.text()`,
`.json()` and `.body` as available in that handler and no other. Both of the collector's POST
endpoints need the body, so the EdgeWorker exports `responseProvider` and nothing else.

Enable the EdgeWorker behaviour, matching **only** these paths:

- `/assets/js/<prefix>.js`
- `/<prefix>/c`
- `/<prefix>/e`
- `/<prefix>/s`

## Setup

1. Get the four values from the ZeroConfig setup page: account id, collector credential, path
   prefix, router URL.
2. Add both Property Manager rules above.
3. Write `config.js`:

   ```js
   const CONFIG = {
     backendUrl: "/<prefix>/__zc-ingest/functions/v1/zeroconfig-router",
     accountId: "<account id>",
     signature: "<collector credential>",
     collector: "akamai/1.0.0",
     prefix: "<prefix>",
     clientScript: "<the browser script, as a string>",
   };
   ```

   Make a copy of `collector/dist/akamai.js` named `main.js`, and paste the entire contents of
   `config.js` at the very top of that copy, above everything already there. Your settings have to
   come first: the collector expects `CONFIG` to exist by the time it runs. The name matters: an EdgeWorker bundle's entry point must be `main.js`.

   Leave `collector/dist/akamai.js` as it came. The update check compares it against the published
   release, so a copy carrying your settings reads as a file you have edited and will not be
   updated over.

   One command, if you prefer that to an editor:

   ```
   cat config.js collector/dist/akamai.js > main.js
   ```

4. `tar czf collector.tgz main.js bundle.json`, upload as a new EdgeWorker version, activate on
   staging, then production.
5. **Add the script tag to your own template** — see the next section.
6. Verify:
   ```
   node scripts/test-collector-conformance.mjs https://your-site.example
   ```

## This target is collect-only by default

The other collectors inject the script tag into `<head>` for you. On Akamai that is possible —
`HtmlRewritingStream` is a real streaming parser, better than the string scan the Fastly target
uses — but it requires routing **all your HTML** through `responseProvider`, and Akamai's own docs
state that a `responseProvider` response is served **uncompressed**.

Uncompressed HTML on every page view is a worse trade than one line in a template, so the
recommended setup is:

```html
<script src="/<prefix>/../assets/js/<prefix>.js" async></script>
```

— i.e. add `<script src="/assets/js/<prefix>.js" async></script>` to your template yourself.

The injection path is implemented and will work if you enable the EdgeWorker on HTML responses too.
Measure the compression cost before you do.

## Limits worth knowing before you deploy

Taken from Akamai's resource-tier documentation. The default tier for a new EdgeWorker ID is
Dynamic Compute.

|                                   | Basic  | Dynamic | Enterprise |
| --------------------------------- | ------ | ------- | ---------- |
| `responseProvider` CPU            | 100 ms | 200 ms  | 300 ms     |
| `responseProvider` wall           | 4 s    | 8 s     | 10 s       |
| `responseProvider` memory         | 2 MB   | 4 MB    | 6 MB       |
| Subrequests in `responseProvider` | 50     | 50      | 50         |

The collector does one subrequest per event and almost no computation, so it sits far inside these.
The one ceiling it could meet is **`createResponse` with a string body: 16 KB.** The minified client
script is a few kilobytes, so there is plenty of room — but it is a hard limit, and if the script
ever approached it the fix is a stream body, which has no limit.

## Forwards are awaited

There is no `waitUntil` here. Akamai documents fire-and-forget — an `httpRequest` that is not
awaited, which the service then tries to finish — but only for `onClientRequest`, and it reports no
failures. Since reading the body forces this collector into `responseProvider` anyway, every
forward is awaited: the visitor pays the round trip, and no conversion is lost to a promise nobody
waited for.

## Click-id cookies and Safari's cap

Safari caps the lifetime of a cookie written through `document.cookie` to a few days, so the 90-day
cookie the browser script asks for is not a 90-day cookie. Attribution for anything with a sales
cycle longer than that quietly degrades, with nothing reporting it.

**On this platform the collector cannot do it, and does not pretend to.** `onClientRequest` has no response, and `responseProvider` runs only for the collector's own paths. Doing it here would need an `onClientResponse` handler attached to the site's normal traffic — a Property Manager change on every page, on the target that has never been run.

So on this target the cookie is written by the page and Safari's cap applies: a visitor who
clicks an ad and converts more than a few days later may not be matched on the click. Hashed
email and phone still match them, which is why form capture matters more here than elsewhere.

## Keep the credential out of the browser

`signature` authorises events for your account. Anyone holding it can post conversions that look
like yours. It belongs in the bundle config only — never in the client script, never in a public
repository, never in a response body. The conformance test checks this.

## Staying up to date

Dependabot cannot help here: a collector you deployed from a file is not a dependency of anything,
and a fork is not an ecosystem it tracks. So the check ships with the collector.

```
node update-collector.mjs --target=akamai            # check
node update-collector.mjs --target=akamai --write    # download the new build
```

**Two versions, released separately.** The collector is this repository's build; the browser script
it serves is a string inside your `config.js`, which we cannot rebuild for you. So a current
collector can be serving a months-old script. Pass `--config=` and the check reports both:

```
node update-collector.mjs --target=akamai --config=config.js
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

The collector reports its version on every forward, so the `collector` column in your ZeroConfig
Server Logs tells you which build is actually serving. Worth checking after an activation, since an
EdgeWorker version that was uploaded but not activated looks identical from the outside.
