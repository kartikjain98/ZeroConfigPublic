// GENERATED — do not edit.
// Built by scripts/build-collector.ts from:
//   collector/core/collector.ts
//   collector/targets/cloudflare/adapter.js
// Run that script after changing either, or --check will fail.
//
// ZeroConfig collector cloudflare/1.2.0

const COLLECTOR_RELEASE = "cloudflare/1.2.0";

/**
 * The portable collector core.
 *
 * ONE FILE, NO IMPORTS, ON PURPOSE
 *
 * This has to run inlined inside a Cloudflare Worker, a Fastly Compute
 * service, an Akamai EdgeWorker, an nginx njs module and a Lambda@Edge
 * function. Those runtimes agree on very little, and three of them have no
 * module loader worth relying on, so the core is a single file with no imports
 * and no dependencies. A bundler would be the usual answer; not needing one is
 * a better answer for code that gets pasted into five host environments.
 *
 * WHY IT DOES NOT SPEAK Request/Response
 *
 * Cloudflare and Fastly hand you a Web `Request`. nginx hands you an njs
 * request object. Lambda@Edge hands you a CloudFront event with a headers map
 * of `{key, value}` arrays. Akamai hands you something else again. A core
 * typed against `Request` would therefore only be portable to half the targets,
 * so this one takes a small neutral shape instead and leaves the translating to
 * each adapter -- which is a dozen lines per platform and the only part that
 * genuinely differs.
 *
 * WHY IT PERFORMS NO I/O
 *
 * `decide()` is pure: it returns what should happen, and the adapter does it.
 * That is what isolates the single biggest behavioural difference between these
 * platforms. Cloudflare has `ctx.waitUntil`, so it can answer the browser
 * before the event has been forwarded; Fastly, njs and Lambda@Edge have no
 * equivalent and must either wait or lose the event. Expressing that as a
 * returned intent rather than a call means the core states the requirement and
 * each adapter satisfies it honestly, instead of one of them silently dropping
 * conversions on a code path that reads as if it works.
 *
 * It also makes the whole core testable in node with no platform at all, which
 * is how the event-shaping and same-origin rules are covered.
 */
/** Bump on any behavioural change. Reported to the router and recorded per event. */
const COLLECTOR_CORE_VERSION = "1.0.0";
/**
 * The ingestion API this collector speaks.
 *
 * Sent on every forward as X-ZeroConfig-Api. Independent of the collector's
 * own version: a collector can be rebuilt many times without the wire format
 * changing, and the thing the router has to reason about is the format.
 *
 * It exists because collectors are about to be held by customers. Once a build
 * we did not deploy is running on someone's CDN, the event shape it sends is
 * frozen for as long as that build lives -- and without a version on the wire
 * the router can only guess, which in practice means never changing anything.
 * Declaring it makes a change possible: the router can accept both shapes for
 * a stated period and tell us which collectors are still on the old one.
 *
 * Only bumped for a change a router could not read: a removed or renamed
 * field, a changed meaning. Adding an optional field does not need it.
 */
const INGESTION_API_VERSION = 1;
/**
 * Is this path one of ours at all?
 *
 * Exists so an adapter can avoid reading the request body for traffic that is
 * merely passing through. A collector sits in front of every request to the
 * customer's site, and on most runtimes a body can only be read once: reading
 * it here would consume the upload and break every form POST on their site.
 * Cheap, and the only safe order.
 */
function isCollectorPath(path, prefix) {
    if (path === `/assets/js/${prefix}.js`)
        return true;
    return path === `/${prefix}/c` || path === `/${prefix}/e` || path === `/${prefix}/s`;
}
/** Reads one cookie out of a Cookie header. Returns null when absent or undecodable. */
function readCookie(cookieHeader, name) {
    for (const part of (cookieHeader ?? "").split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1)
            continue;
        if (part.slice(0, idx).trim() !== name)
            continue;
        try {
            return decodeURIComponent(part.slice(idx + 1).trim());
        }
        catch {
            return null;
        }
    }
    return null;
}
/** A string, clamped, or null for anything empty or not a string. */
function clamp(value, max) {
    return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}
/**
 * Is this POST coming from a page on the collector's own origin?
 *
 * The collection endpoints are reachable by anyone who reads the injected
 * script, so the path is not a secret and was never meant to be one. What the
 * path cannot do is stop a forged conversion being posted straight here, which
 * the collector would then sign and the router would accept -- enough to poison
 * an advertiser's optimisation deliberately.
 *
 * Our script only ever calls these from a same-origin page via fetch(). Every
 * current browser labels that Sec-Fetch-Site: same-origin, and a POST carries
 * Origin even where Sec-Fetch-* is unsupported, so requiring one of the two
 * costs no real traffic. It does not stop an attacker who sets the headers
 * himself; it removes the one-line version, and the router's per-account
 * ceiling bounds the rest.
 *
 * Absent both headers, the answer is no. That is the one judgement here worth
 * keeping: a permissive default would turn every collector into an open relay
 * for anything that is not a browser.
 */
function sameOriginOnly(req) {
    const site = req.header("sec-fetch-site");
    if (site)
        return site === "same-origin";
    const origin = req.header("origin");
    if (!origin)
        return false;
    const host = hostOfOrigin(origin);
    return host !== null && host === req.host;
}
/**
 * The host part of an Origin header.
 *
 * Uses URL where there is one, because it normalises away a default port and
 * is the behaviour every deployed collector has had. Falls back to parsing the
 * string, because not every runtime this core targets provides URL -- njs in
 * particular. Without the fallback, a `new URL` that threw ReferenceError
 * would be caught as "not same origin" and silently refuse every browser that
 * sends Origin without Sec-Fetch-Site.
 */
function hostOfOrigin(origin) {
    try {
        return new URL(origin).host;
    }
    catch {
        // Either an invalid origin or a runtime with no URL. Both land here.
    }
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)$/i.exec(origin.trim());
    if (!match)
        return null;
    const scheme = match[1].toLowerCase();
    let host = match[2];
    // Match URL's normalisation: a default port is not part of the host.
    if (scheme === "https" && host.endsWith(":443"))
        host = host.slice(0, -4);
    if (scheme === "http" && host.endsWith(":80"))
        host = host.slice(0, -3);
    return host.length ? host.toLowerCase() : null;
}
function headers(config) {
    return {
        "Content-Type": "application/json",
        "X-ZeroConfig-Account": config.accountId,
        "X-ZeroConfig-Signature": config.signature,
        "X-ZeroConfig-Collector": config.collector,
        "X-ZeroConfig-Api": String(INGESTION_API_VERSION),
    };
}
/** The empty config. Returned whenever the rules cannot be fetched. */
const NO_RULES = { bridges: [], selectors: [] };
/**
 * The event as the backend receives it.
 *
 * Browser-supplied fields are clamped; everything identifying is read from
 * headers and cookies on this side, where the page cannot set it. That split is
 * the reason a collector exists at all rather than the page posting directly.
 */
function buildEvent(body, req) {
    const userData = body.user_data && typeof body.user_data === "object"
        ? body.user_data
        : {};
    const cookies = req.header("cookie");
    return {
        event_name: clamp(body.event_name, 100),
        event_id: clamp(body.event_id, 100),
        url: clamp(body.url, 2000),
        referrer: clamp(body.referrer, 2000),
        user_data: { email: clamp(userData.email, 320), phone: clamp(userData.phone, 40) },
        custom_data: body.custom_data && typeof body.custom_data === "object" ? body.custom_data : {},
        consent: body.consent && typeof body.consent === "object" ? body.consent : null,
        // The browser script's own version, as the script reports it.
        //
        // Passed through rather than asserted: the collector does not know which
        // script it is serving, because the script is a string in its config and
        // the two are released separately. A collector can therefore be current
        // while the script it hands out is months old, and this is the only thing
        // that makes that visible -- clamped, like every other browser-supplied
        // field, since a page can send whatever it likes here.
        script_version: clamp(body.script_version, 20),
        // The browser sends Sec-GPC on the request itself, so the opt-out is caught
        // even where the page script could not read navigator.globalPrivacyControl.
        gpc: req.header("sec-gpc") === "1",
        gclid: readCookie(cookies, "_zc_gclid"),
        // The Insight Tag writes li_fat_id itself; ours is the fallback.
        li_fat_id: readCookie(cookies, "_zc_li_fat_id") || readCookie(cookies, "li_fat_id"),
        // Meta's own pixel writes _fbc; ours is the fallback when it isn't there.
        fbc: readCookie(cookies, "_fbc") || readCookie(cookies, "_zc_fbc"),
        fbp: readCookie(cookies, "_fbp"),
        // ChatGPT Ads: OpenAI's pixel writes __oppref, ours is the fallback.
        // __obref only exists where their pixel is installed.
        oppref: readCookie(cookies, "__oppref") || readCookie(cookies, "_zc_oppref"),
        obref: readCookie(cookies, "__obref"),
        client_ip: req.clientIp,
        user_agent: req.header("user-agent"),
    };
}
/**
 * The click identifiers worth persisting, and the cookie each belongs in.
 *
 * Mirrors what the browser script reads back, so the two cannot disagree:
 * the script fills hidden CRM fields from these same cookie names.
 */
const CLICK_IDS = [
    { param: "gclid", cookie: "_zc_gclid" },
    { param: "li_fat_id", cookie: "_zc_li_fat_id" },
    // Meta matches on fbc, not the bare fbclid: fb.<subdomain>.<click time>.<id>.
    { param: "fbclid", cookie: "_zc_fbc", fbc: true },
    { param: "oppref", cookie: "_zc_oppref" },
];
/** 90 days, the same lifetime the browser script asks for. */
const CLICK_ID_MAX_AGE = 7776000;
/**
 * Is this value safe to put in a Set-Cookie header?
 *
 * THE REASON THIS FUNCTION EXISTS
 *
 * The value comes from the query string of a URL anyone can construct, and it
 * is about to be written into a response header. A value containing CR or LF
 * would end the header and start another, letting a crafted link set any
 * header -- including another Set-Cookie -- on a response from the customer's
 * own domain. That is header injection, and the fact that the collector runs
 * in front of the real site is exactly what would make it serious.
 *
 * So this is an allowlist, not an escape: unreserved URL characters plus the
 * few separators real click ids use. Anything else means the value is dropped
 * rather than cleaned, because a half-cleaned click id matches nothing anyway
 * and silently dropping one costs a single conversion, while getting this
 * wrong costs the customer's domain.
 */
function safeCookieValue(value) {
    if (value.length === 0 || value.length > 512)
        return false;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        const ok = (c >= 48 && c <= 57) || // 0-9
            (c >= 65 && c <= 90) || // A-Z
            (c >= 97 && c <= 122) || // a-z
            c === 45 || // -
            c === 46 || // .
            c === 95 || // _
            c === 126 || // ~
            c === 37; // % -- click ids arrive percent-encoded
        if (!ok)
            return false;
    }
    return true;
}
/** One value out of a raw query string, without needing URLSearchParams. */
function queryParam(query, name) {
    if (!query)
        return null;
    const parts = query.split("&");
    for (const part of parts) {
        const eq = part.indexOf("=");
        if (eq === -1)
            continue;
        if (part.slice(0, eq) !== name)
            continue;
        // Deliberately NOT decoded. The value goes straight into a cookie, and
        // the browser script reads it back with decodeURIComponent, which is what
        // it already does for a cookie the page wrote. Decoding here and
        // re-encoding there is two chances to disagree about a "+".
        return part.slice(eq + 1);
    }
    return null;
}
/**
 * The Set-Cookie values for whatever click identifiers are on this URL.
 *
 * Returns an empty array for every request that is not a landing with a click
 * id, which is almost all of them.
 */
function clickIdCookies(query, cookieDomain, now) {
    const out = [];
    for (const entry of CLICK_IDS) {
        const raw = queryParam(query, entry.param);
        if (raw === null || !safeCookieValue(raw))
            continue;
        const value = entry.fbc ? "fb.1." + String(now) + "." + raw : raw;
        out.push(entry.cookie +
            "=" +
            value +
            "; Path=/; Max-Age=" +
            String(CLICK_ID_MAX_AGE) +
            "; SameSite=Lax; Secure" +
            // Not HttpOnly, and that is not an oversight: the browser script reads
            // these back to fill hidden CRM fields, so the page has to see them.
            // Server-SET is what defeats the cap; server-only would break capture.
            (cookieDomain ? "; Domain=" + cookieDomain : ""));
    }
    return out;
}
/**
 * The whole routing decision, for every platform.
 *
 * Deliberately total: every request returns a Decision, and anything not ours
 * returns `origin`. A collector sits in front of all traffic to the customer's
 * site, so "no opinion" has to mean "serve their site untouched" rather than
 * falling through to anything else.
 */
function decide(req, config) {
    const scriptPath = `/assets/js/${config.prefix}.js`;
    const endpoint = (kind) => `/${config.prefix}/${kind}`;
    if (req.path === scriptPath) {
        return {
            action: "serve-script",
            body: config.clientScript,
            contentType: "application/javascript; charset=utf-8",
            cacheSeconds: 300,
        };
    }
    // The account's capture rules, signed on this side so the browser never
    // carries the credential, and briefly cached so a page load does not cost a
    // round trip to the backend every time.
    if (req.path === endpoint("c") && req.method === "GET") {
        return {
            action: "relay",
            forward: {
                url: config.backendUrl,
                headers: headers(config),
                body: JSON.stringify({ config: true }),
            },
            // No rules beats an error: the script simply captures nothing extra.
            fallback: NO_RULES,
            cacheSeconds: 60,
        };
    }
    // A vendor message captured while the customer runs listen mode.
    if (req.path === endpoint("s") && req.method === "POST") {
        if (!sameOriginOnly(req))
            return { action: "reject", status: 403, body: { status: "forbidden" } };
        const parsed = parseBody(req.bodyText);
        if (!parsed)
            return { action: "reject", status: 400, body: { status: "invalid" } };
        if (typeof parsed.origin !== "string") {
            return { action: "reject", status: 400, body: { status: "invalid" } };
        }
        return {
            action: "accept",
            status: 202,
            body: { status: "accepted" },
            forward: {
                url: config.backendUrl,
                headers: headers(config),
                body: JSON.stringify({
                    sample: {
                        origin: parsed.origin,
                        payload: parsed.payload,
                        page_url: clamp(parsed.page_url, 2000),
                    },
                }),
            },
        };
    }
    if (req.path === endpoint("e") && req.method === "POST") {
        if (!sameOriginOnly(req))
            return { action: "reject", status: 403, body: { status: "forbidden" } };
        const parsed = parseBody(req.bodyText);
        if (!parsed)
            return { action: "reject", status: 400, body: { status: "invalid" } };
        const event = buildEvent(parsed, req);
        // Checked after shaping rather than before, so the clamping decides what
        // counts as a name: a 0-length or non-string event_name is not an event.
        if (!event.event_name)
            return { action: "reject", status: 400, body: { status: "invalid" } };
        return {
            action: "accept",
            status: 202,
            body: { status: "accepted" },
            forward: {
                url: config.backendUrl,
                headers: headers(config),
                body: JSON.stringify({ event }),
            },
        };
    }
    return {
        action: "origin",
        injectIntoHead: `<script src="${scriptPath}" async></script>`,
        setCookies: clickIdCookies(req.query, config.cookieDomain, Date.now()),
    };
}
/**
 * Appends a tag to the end of <head> while the body streams past.
 *
 * Lives in the core because it uses only Web Streams, so every target without
 * a real HTML rewriter can share one implementation. Cloudflare does not use
 * it: HTMLRewriter is a proper streaming parser and strictly better where it
 * is available.
 *
 * A string scan, not a parser. It rewrites the FIRST `</head>` it sees and
 * then stops looking, which is right for any document with a head and
 * harmless for one without -- that response passes through untouched.
 *
 * The scan holds back a few bytes between chunks, because `</head>` can be
 * split across a chunk boundary. A naive per-chunk indexOf would miss it and
 * silently stop injecting on exactly the large pages where streaming matters,
 * with nothing anywhere to say tracking had stopped.
 *
 * It deliberately does not understand markup. A `</head>` inside a comment or
 * a script string would match; in a real document that is vanishingly rare,
 * and the failure is a tag placed slightly early rather than a broken page.
 */
function injectIntoHead(response, tag) {
    const contentType = response.headers.get("Content-Type") ?? "";
    if (!contentType.includes("text/html") || !response.body)
        return response;
    const NEEDLE = "</head>";
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const reader = response.body.getReader();
    let pending = "";
    let injected = false;
    const stream = new ReadableStream({
        /**
         * Always either enqueues or closes before returning.
         *
         * A pull that returns having done neither is not reliably called again --
         * it leaves the consumer's read pending forever, which shows up as a page
         * that never finishes loading. That is a stream-implementation detail, and
         * this code runs on four different ones, so the loop removes the
         * dependency instead of betting on them agreeing.
         */
        async pull(controller) {
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) {
                    if (pending)
                        controller.enqueue(encoder.encode(pending));
                    controller.close();
                    return;
                }
                const text = pending + decoder.decode(chunk.value, { stream: true });
                if (injected) {
                    pending = "";
                    controller.enqueue(encoder.encode(text));
                    return;
                }
                const at = text.indexOf(NEEDLE);
                if (at !== -1) {
                    injected = true;
                    pending = "";
                    controller.enqueue(encoder.encode(text.slice(0, at) + tag + text.slice(at)));
                    return;
                }
                // Hold back enough to catch a needle split across the boundary.
                const keep = NEEDLE.length - 1;
                if (text.length > keep) {
                    controller.enqueue(encoder.encode(text.slice(0, text.length - keep)));
                    pending = text.slice(text.length - keep);
                    return;
                }
                // Not enough held back to be sure yet: keep reading rather than
                // returning with nothing enqueued.
                pending = text;
            }
        },
        cancel(reason) {
            void reader.cancel(reason);
        },
    });
    // Content-Length is now wrong by the length of the tag, and a stale one
    // truncates the page in the browser. Dropped rather than recomputed: the
    // body is streaming, so its final length is not known here.
    const headers = new Headers(response.headers);
    headers.delete("Content-Length");
    return new Response(stream, { status: response.status, headers });
}
/** JSON object or null. A non-object body (array, string, number) is not valid here. */
function parseBody(text) {
    if (text === null || text === "")
        return null;
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}


/**
 * Cloudflare Workers adapter.
 *
 * Concatenated after the core at build time, so the core's exports are already
 * in scope here. Plain JavaScript rather than TypeScript: this file is shipped
 * verbatim into the worker, and the only thing a compile step could add is a
 * chance for the shipped code to differ from the reviewed code.
 *
 * Everything platform-specific about running the collector on Cloudflare is in
 * this file, and it is three things:
 *
 *   ctx.waitUntil       -- answer the browser before the event is forwarded
 *   HTMLRewriter        -- streaming injection of the script tag
 *   cf-connecting-ip    -- the visitor's address
 *
 * Every other target differs from this one in exactly those three places,
 * which is what the core being I/O-free is for.
 *
 * CONFIG is injected above this file by the build.
 */

/** Translates a Workers Request into the shape the core understands. */
function toNeutral(request, url, bodyText) {
  return {
    method: request.method,
    path: url.pathname,
    // Without the leading "?", which is what the core expects.
    query: url.search.slice(1),
    host: url.host,
    header: function (name) {
      return request.headers.get(name);
    },
    bodyText: bodyText,
    // Cloudflare's own header, and the only trustworthy source here: it is set
    // by the edge and cannot be spoofed by the client, unlike X-Forwarded-For.
    clientIp: request.headers.get("cf-connecting-ip"),
  };
}

function jsonResponse(body, status, cacheSeconds) {
  var headers = { "Content-Type": "application/json" };
  if (cacheSeconds) headers["Cache-Control"] = "public, max-age=" + cacheSeconds;
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}

async function runDecision(decision, request, ctx) {
  if (decision.action === "serve-script") {
    return new Response(decision.body, {
      headers: {
        "Content-Type": decision.contentType,
        "Cache-Control": "public, max-age=" + decision.cacheSeconds,
      },
    });
  }

  if (decision.action === "reject") {
    return jsonResponse(decision.body, decision.status);
  }

  // The answer to the browser IS the backend's answer, so this one is awaited.
  // Any failure returns the fallback rather than an error: the page keeps
  // working with no extra capture rules, which is the correct degradation.
  if (decision.action === "relay") {
    var res;
    try {
      res = await fetch(decision.forward.url, {
        method: "POST",
        headers: decision.forward.headers,
        body: decision.forward.body,
      });
    } catch (e) {
      return jsonResponse(decision.fallback, 200);
    }
    if (!res.ok) return jsonResponse(decision.fallback, 200);
    var body = await res.json().catch(function () {
      return decision.fallback;
    });
    return jsonResponse(body, 200, decision.cacheSeconds);
  }

  // waitUntil is what lets the browser be answered immediately while the
  // forward completes after the response. The targets without it have to wait
  // or lose the event; this one does not.
  if (decision.action === "accept") {
    ctx.waitUntil(
      fetch(decision.forward.url, {
        method: "POST",
        headers: decision.forward.headers,
        body: decision.forward.body,
      }),
    );
    return jsonResponse(decision.body, decision.status);
  }

  // Not ours. Serve the customer's site, injecting the tag into <head> as the
  // response streams past.
  var response = await fetch(request);
  // Click ids off the landing URL, set from here rather than by the page: a
  // cookie written through document.cookie is capped to a few days by Safari,
  // and one sent as a header from the site's own origin is not.
  if (decision.setCookies.length) {
    response = new Response(response.body, response);
    for (var i = 0; i < decision.setCookies.length; i++) {
      response.headers.append("Set-Cookie", decision.setCookies[i]);
    }
  }
  if (
    decision.injectIntoHead &&
    (response.headers.get("Content-Type") || "").includes("text/html")
  ) {
    try {
      return new HTMLRewriter()
        .on("head", {
          element: function (e) {
            e.append(decision.injectIntoHead, { html: true });
          },
        })
        .transform(response);
    } catch (e) {
      // Malformed markup is the site's business, not a reason to break it.
      return response;
    }
  }
  return response;
}

async function handle(request, ctx) {
  var url = new URL(request.url);

  // The body is read ONLY for paths that are ours. A Workers Request body can
  // be read once, so reading it here for pass-through traffic would consume
  // the customer's own form uploads and break their site.
  var bodyText = null;
  if (request.method === "POST" && isCollectorPath(url.pathname, CONFIG.prefix)) {
    try {
      bodyText = await request.text();
    } catch (e) {
      bodyText = null;
    }
  }

  return await runDecision(decide(toNeutral(request, url, bodyText), CONFIG), request, ctx);
}

export default {
  // This worker sits in front of every request to the customer's domain, so an
  // uncaught throw would replace their site with a Cloudflare error page. Any
  // failure falls back to the untouched origin response: tracking is worth
  // losing, the site is not.
  async fetch(request, env, ctx) {
    try {
      return await handle(request, ctx);
    } catch (e) {
      try {
        return await fetch(request);
      } catch (e2) {
        return new Response("Upstream unavailable", { status: 502 });
      }
    }
  },
};
