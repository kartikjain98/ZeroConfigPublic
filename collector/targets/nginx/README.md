# ZeroConfig collector for nginx + njs

Written for: whoever administers the nginx that terminates TLS for the site being tracked.

> **Not yet run on a real nginx.** The adapter's logic is covered by
> `scripts/test-collector-nginx.mjs`, which drives it through a stand-in for njs, but a stand-in
> cannot prove the adapter runs under njs itself. Deploy it on staging, run the conformance test,
> and treat the first production run as a test.

Unlike the CDN targets, this one splits the work between njs and nginx, because nginx is already
better at most of it:

| Job                          | Done by                |
| ---------------------------- | ---------------------- |
| The four collector endpoints | njs (`js_content`)     |
| Injecting the script tag     | **nginx** `sub_filter` |
| Proxying everything else     | **nginx** `proxy_pass` |
| Compression                  | **nginx** `gzip`       |

`sub_filter` is C, it streams, and it is strictly better than anything JavaScript could do to a
response body here. The njs module never touches your HTML.

## Requirements

- nginx with the **njs module** (`nginx-module-njs`, or the `nginx` image plus the package).
- A **resolver** and a **trusted certificate**, both in `nginx.conf`. `ngx.fetch` cannot make an
  outbound request without a resolver, and cannot make an HTTPS one without a CA bundle. Missing
  either means every forward fails at runtime with nothing saying configuration is the cause — so
  this is the first thing to check if events never arrive.

## Setup

1. Get your four values from the ZeroConfig setup page: account id, collector credential, path
   prefix, router URL.
2. Write `config.js`:

   ```js
   const CONFIG = {
     backendUrl: "https://<project>.supabase.co/functions/v1/zeroconfig-router",
     accountId: "<account id>",
     signature: "<collector credential>",
     collector: "nginx/1.0.0",
     prefix: "<prefix>",
     clientScript: "<the browser script, as a string>",
   };
   ```

   Make a copy of `collector/dist/nginx.js` at `/etc/nginx/njs/collector.js`, and paste the entire
   contents of `config.js` at the very top of that copy, above everything already there. The order
   is not optional: the collector expects `CONFIG` to exist by the time it runs, and njs refuses to
   load the module otherwise.

   Leave `collector/dist/nginx.js` as it came. The update check compares it against the published
   release, so a copy carrying your settings reads as a file you have edited and will not be
   updated over.

   One command, if you prefer that to an editor:

   ```
   cat config.js collector/dist/nginx.js > /etc/nginx/njs/collector.js
   ```

3. Merge `nginx.conf` from this directory into your own, replacing `__PREFIX__`, `__ORIGIN__` and
   `__SERVER_NAME__`.
4. `nginx -t && nginx -s reload`
5. Verify:
   ```
   node scripts/test-collector-conformance.mjs https://your-site.example
   ```

## If nginx is not the first hop

`r.remoteAddress` is the peer. Behind a load balancer or a CDN that is the _device_, not the
visitor — and the collector forwards it as the client IP, which every ad platform uses for
matching. A wrong value lowers every match rate with nothing reporting it.

Where something else terminates the connection:

```nginx
set_real_ip_from <the proxy's address or range>;
real_ip_header X-Forwarded-For;
real_ip_recursive on;
```

Only trust ranges you control. `real_ip_header` reads a client-supplied header, so trusting the
wrong source lets a visitor choose their own IP.

## Request bodies must stay in memory

njs reads the body as `r.requestText`, which is `undefined` when nginx has spooled it to a
temporary file. The location blocks set `client_body_buffer_size` well above the size of an event
for that reason. If you lower it, events larger than the buffer are silently refused as malformed.

## Forwards are awaited

There is no `waitUntil` here and no fire-and-forget: njs ties promises to the request. Every
forward is awaited, so the visitor's beacon waits for a round trip to the ingestion endpoint. A
slower beacon beats a lost conversion.

## Click-id cookies and Safari's cap

Safari caps the lifetime of a cookie written through `document.cookie` to a few days, so the 90-day
cookie the browser script asks for is not a 90-day cookie. Attribution for anything with a sales
cycle longer than that quietly degrades, with nothing reporting it.

**On this platform the collector handles it.** nginx sets them with `add_header` from values the collector computes (`js_set`), because on this target njs never sees a page request. Both are in `nginx.conf` — if you merge your own config by hand, keep the four `js_set` lines and the `add_header Set-Cookie` lines together, or the cookies silently revert to being written by the page.

A `Set-Cookie` from the site's own origin is not capped, and being in the request path is the only way to send one — which is what a collector can do and a tag cannot.

## Keep the credential out of the browser

`signature` authorises events for your account; anyone holding it can post conversions that look
like yours. It belongs in `/etc/nginx/njs/collector.js` only — never in the client script, never in
a public repository, never in a response body. The conformance test checks this.

## Staying up to date

Dependabot cannot help here: a collector you deployed from a file is not a dependency of anything,
and a fork is not an ecosystem it tracks. So the check ships with the collector.

```
node update-collector.mjs --target=nginx            # check
node update-collector.mjs --target=nginx --write    # download the new build
```

**Two versions, released separately.** The collector is this repository's build; the browser script
it serves is a string inside your `config.js`, which we cannot rebuild for you. So a current
collector can be serving a months-old script. Pass `--config=` and the check reports both:

```
node update-collector.mjs --target=nginx --config=config.js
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

Replace `collector.js`, `nginx -t`, reload. The collector reports its version on every forward, so
the `collector` column in your ZeroConfig Server Logs tells you which build is actually serving —
worth checking after a reload that may not have taken.
