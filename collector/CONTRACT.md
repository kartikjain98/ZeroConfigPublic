# The collector contract

Written for: an engineer writing or reviewing a ZeroConfig collector.

A collector is any program that collects conversion events from a page on your own domain and
forwards them to ZeroConfig. This document is what one has to do. It is normative: a collector that
holds to these seven rules is supported, whatever it runs on, and a collector that breaks one is
not — even if we wrote it.

That matters because we do not deploy your collector and cannot inspect it. "Supported" therefore
has to mean _passes conformance_, or it means nothing. A hand-rolled Varnish module that passes is
as supportable as our own Fastly build; a platform nobody here has tried needs no blessing in
advance. Run the test and see:

```
node scripts/test-collector-conformance.mjs https://your-site.example
```

## What a collector is for

Three capabilities. Only two are required.

|       | Capability                                             | Required                                  |
| ----- | ------------------------------------------------------ | ----------------------------------------- |
| **A** | Rewrite HTML to add the script tag                     | No — put the tag in your template instead |
| **B** | Answer requests on a path on the customer's own domain | **Yes**                                   |
| **C** | Make an outbound call carrying the account credential  | **Yes**                                   |

B is the entire reason the product exists: a request to the customer's own origin is not a
third-party request, so it is not dropped by the things that drop third-party requests. C is what
keeps the credential off the page.

Every platform that cannot host a collector fails for the same reason: it will run your JavaScript
but will not answer a request on the customer's domain.

## The four endpoints

All four live under a per-account random prefix.

| Path                     | Method | Behaviour                                                                          |
| ------------------------ | ------ | ---------------------------------------------------------------------------------- |
| `/assets/js/<prefix>.js` | GET    | Serve the client script. Cache 300s.                                               |
| `/<prefix>/c`            | GET    | Forward `{"config":true}`, relay the reply. Cache 60s. Empty rules on any failure. |
| `/<prefix>/e`            | POST   | Same-origin only. Shape the event, forward it, answer `202`.                       |
| `/<prefix>/s`            | POST   | Same-origin only. Forward the captured message, answer `202`.                      |
| anything else            | any    | The customer's own site, untouched.                                                |

## The seven rules

### 1. Refuse cross-origin posts

Accept a POST to `/e` or `/s` only when `Sec-Fetch-Site: same-origin`, or — where that header is
absent — when the `Origin` host equals the request host. **With neither header present, refuse.**

This is the rule to get right. The collection path is readable by anyone who views the injected
script, so it is not a secret and never was. What the path cannot do is stop a forged conversion
being posted straight at the collector, which would then sign it and have it accepted. A collector
that permits a foreign post is an endpoint for forging conversions into the customer's own ad
accounts, and it looks completely healthy from every other angle.

It does not stop an attacker who sets the headers himself. It removes the one-line version, and the
ingestion endpoint's per-account ceiling bounds the rest.

### 2. Never let the credential reach the page

The credential goes on the outbound call only. It must not appear in the client script, in any
response body, in a log a customer can read, or in a public repository. A credential in the page is
a permanent conversion-forging key for that account.

### 3. Serve under the account's own prefix

Use the prefix the account was issued; do not invent one, and do not use a fixed path. A fixed path
like `/collect` is what lets one blocklist rule stop collection across every customer at once.

### 4. Scope cookies as the account is configured

`_zc_gclid`, `_zc_fbc`, `_zc_li_fat_id` and the ChatGPT click id are host-only by default, and
carry a `domain=` attribute only where the account asked for it.

Scope them wrongly and **browsers discard the cookie without a word** — no console error, no
failed request, nothing in any log. Click-id capture simply stops. Supply the registrable domain
explicitly; do not derive it from a hostname, which needs a public-suffix list to do correctly.

**Set them from the server where the platform allows it.** Safari caps the lifetime of a cookie
written through `document.cookie` to a few days, so the 90 days the browser script asks for is not
90 days — and a B2B sales cycle is routinely longer than the cap. A `Set-Cookie` sent by the site's
own origin is not capped that way. The core returns the values on the `origin` decision
(`setCookies`); attach them to the response the visitor gets.

Two consequences worth stating plainly:

- **The cookie must stay readable by the page.** No `HttpOnly`: the browser script reads these back
  to fill hidden CRM fields. It is being _set_ by the server that matters, not being hidden from
  the page.
- **The value comes off a URL anyone can construct.** It is written into a response header on the
  customer's own domain, so a CR or LF in it would end that header and begin another. The core
  drops any value outside a strict allowlist rather than escaping it; a collector that builds the
  header itself must do the same.

A platform with no response to attach a header to — a CloudFront viewer-request trigger, an Akamai
`onClientRequest` — cannot do this, and should say so rather than appear to.

### 5. Fetch capture rules at runtime

Ask `/<prefix>/c` for the account's element and plugin rules, and cache for 60 seconds. They live
server-side so the customer can change them without rebuilding anything. A collector that compiles
them in is a collector that needs redeploying every time someone edits a selector.

On any failure, serve empty rules rather than an error. The page then captures nothing extra and
keeps working.

### 6. Pass consent signals through unchanged

Report what the page observed, including `Sec-GPC` from the request itself, and let the ingestion
endpoint apply precedence. Do not decide locally. A collector that decides for itself will
sometimes disagree with the endpoint, and the disagreement will be invisible to everyone.

### 7. Identify yourself and your version

Send `X-ZeroConfig-Collector: <platform>/<version>` and `X-ZeroConfig-Api: <n>` on every forward.

The first is recorded per event, so a support question starts from a known build instead of a
guess. The second says which wire format you speak.

## Server-side fields

These are read by the collector from headers and cookies, where a page cannot set them. That split
is the reason a collector exists rather than the page posting directly.

| Field                                                 | Source                                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `client_ip`                                           | the platform's own value — `cf-connecting-ip`, `Fastly-Client-IP`, `True-Client-IP`, `request.clientIp`, `r.remoteAddress` |
| `gpc`                                                 | `Sec-GPC: 1` on the request                                                                                                |
| `gclid`, `fbc`, `fbp`, `li_fat_id`, `oppref`, `obref` | cookies                                                                                                                    |
| `user_agent`                                          | the request header                                                                                                         |

**`client_ip` is not cosmetic.** It feeds Meta's `client_ip_address`, Google's
`landingPageDeviceInfo`, LinkedIn's user ids and OpenAI's user block. A collector reading the wrong
header lowers every destination's match rate and reports nothing.

## The ingestion API, and how it changes

One `POST` to the ingestion endpoint, with `X-ZeroConfig-Account`, `X-ZeroConfig-Signature`,
`X-ZeroConfig-Collector` and `X-ZeroConfig-Api`. The body is one of `{event}`, `{config:true}` or
`{sample}`.

**Current version: 1.** A missing `X-ZeroConfig-Api` is read as 1, because every collector built
before the header existed sends none.

### Deprecation policy

The version is bumped only for a change a collector could not otherwise survive: a removed or
renamed field, or a changed meaning. Adding an optional field does not bump it.

When a version is introduced:

1. Both versions are accepted. No collector is asked to change at a time not of its choosing.
2. The old version stays accepted for **at least 12 months** from the day the new one ships.
3. Before removal, `event_logs.collector` is used to find who is still sending the old version, and
   those accounts are contacted directly.
4. Removal is announced in the repository's releases and in the app.

The reason the window is long: we cannot redeploy your collector for you. Dropping a version early
would stop conversions for every customer still running a build that speaks it, and they would find
out from their ad spend.

## Credential rotation

The credential is `v1.<keyId>.<hmac>`. Rotating it in the app increments the key id, which refuses
the previous credential for that account **immediately** — so the collector must be rebuilt, and
there is a gap in collection until it is. That gap is the point: a revocation that waited would not
be one.

Rotate if the credential may have been exposed — a shared CI log, a former contractor, a repository
that turned out to be public.
