# ZeroConfig collector for Cloudflare Workers

Written for: whoever administers the Cloudflare zone in front of the site being tracked.

> **This is the one target running live on production traffic.** It is also the only one ZeroConfig
> can deploy for you.

## Two ways to deploy this

**One click, from ZeroConfig.** Open **Setup**, connect Cloudflare, pick the domain, press deploy.
ZeroConfig builds the worker with your values, uploads it, and attaches the route. Nothing in this
directory is needed. Most people should do this.

**By hand, from this repository.** For a security policy that will not grant a third party an API
token able to write Workers config. You get the same worker; you run the upload. The rest of this
README is that path.

## Setup, by hand

1. **Get your four values** from the ZeroConfig setup page: account id, collector credential, path
   prefix, router URL. Also note your **cookie domain** — see step 2.

2. **Write `config.js`.** Anywhere convenient — it is a scratch file, and the next step is
   what consumes it.

   ```js
   const CONFIG = {
     backendUrl: "https://<project>.supabase.co/functions/v1/zeroconfig-router",
     accountId: "<your account id>",
     signature: "<your collector credential>",
     collector: "cloudflare/1.0.0",
     prefix: "<your path prefix>",
     clientScript: "<the browser script, as a string>",
   };
   ```

   Make a copy of `collector/dist/cloudflare.js` named `index.js`, and paste the entire contents of
   `config.js` at the very top of that copy, above everything already there. Your settings have to
   come first: the collector expects `CONFIG` to exist by the time it runs.

   Leave `collector/dist/cloudflare.js` as it came. The update check compares it against the published
   release, so a copy carrying your settings reads as a file you have edited and will not be
   updated over.

   One command, if you prefer that to an editor:

   ```
   cat config.js collector/dist/cloudflare.js > index.js
   ```

3. **One worker per domain.** The cookie domain is compiled into the client script, so a worker
   shared between two zones serves one domain a script that sets cookies for a host it is not
   under. Browsers discard such a cookie **silently**: click-id capture stops on that domain with
   nothing in any log reporting it. This happened on live traffic, which is why ZeroConfig's own
   deploy path names the script after the domain:

   ```
   zeroconfig-tracker-<domain, lowercased, non-alphanumerics to hyphens>
   ```

   Follow the same rule, or any rule that guarantees one script per domain.

4. **Upload and route it.** With wrangler, using `wrangler.toml` in this directory:

   ```
   npx wrangler deploy
   ```

   The route pattern must be `your-domain.example/*` — the collector has to see every request to
   decide which are its own, and it returns everything else to the origin untouched.

5. **Verify**:

   ```
   node scripts/test-collector-conformance.mjs https://your-site.example
   ```

   It checks the things that are dangerous to get wrong rather than the things that are easy to
   see. Do not skip it.

## What this target gets that the others do not

- **`ctx.waitUntil`** — the browser is answered `202` _before_ the event is forwarded. Fastly, njs
  and Lambda@Edge have no equivalent and must await the forward, so a visitor's beacon there waits
  for a round trip. This is the fastest of the five for that reason.
- **`HTMLRewriter`** — the script tag is injected into `<head>` by a streaming parser, so page size
  does not matter and a malformed document cannot break the injection. Injection is wrapped in a
  passthrough: if it throws, the page is served unmodified rather than broken.
- **`cf-connecting-ip`** — set by Cloudflare's edge and not spoofable by the client, unlike
  `X-Forwarded-For`. Nothing to configure and no trusted-proxy setting to get wrong.

## Click-id cookies and Safari's cap

Safari caps the lifetime of a cookie written through `document.cookie` to a few days, so the 90-day
cookie the browser script asks for is not a 90-day cookie. Attribution for anything with a sales
cycle longer than that quietly degrades, with nothing reporting it.

**On this platform the collector handles it.** The collector sets them on the origin response, so Safari's cap on page-written cookies does not apply.

A `Set-Cookie` from the site's own origin is not capped, and being in the request path is the only way to send one — which is what a collector can do and a tag cannot.

## Keep the credential out of the browser

`signature` authorises events for your account; anyone holding it can post conversions that look
like yours. It belongs in the worker source only — never in the client script, never in a public
repository, never in a response body. The conformance test checks this.

## Staying up to date

If you deployed from ZeroConfig, redeploying from the Setup page gives you the current build and
there is nothing to track.

If you deployed by hand, Dependabot cannot help: a collector you deployed from a file is not a
dependency of anything, and a fork is not an ecosystem it tracks. So the check ships with the
collector.

```
node update-collector.mjs --target=cloudflare            # check
node update-collector.mjs --target=cloudflare --write    # download the new build
```

**Two versions, released separately.** The collector is this repository's build; the browser script
it serves is a string inside your `config.js`, which we cannot rebuild for you. So a current
collector can be serving a months-old script. Pass `--config=` and the check reports both:

```
node update-collector.mjs --target=cloudflare --config=config.js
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

Rebuild `index.js` from your `config.js` and the new `dist/cloudflare.js`, then `wrangler deploy`.
The route does not change. The collector reports its version on every forward, so the `collector`
column in your ZeroConfig Server Logs tells you which build is actually serving.
