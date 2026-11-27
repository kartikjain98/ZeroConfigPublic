/**
 * Fastly Compute adapter.
 *
 * Concatenated after the core at build time, so the core's functions are
 * already in scope. CONFIG is injected above both by the build.
 *
 * HOW THIS DIFFERS FROM CLOUDFLARE, WHICH IS THE WHOLE POINT OF THE CORE
 *
 * 1. There is no ctx.waitUntil. Fastly runs one request to completion and
 *    tears the instance down, so a forward started and not awaited is a
 *    forward that may never leave. Every forward here is therefore AWAITED,
 *    which costs the visitor the round trip to the ingestion endpoint on an
 *    event. That is a real, visible difference from the Cloudflare collector
 *    and it is the honest trade: a slower beacon beats a lost conversion.
 *
 * 2. Outbound requests must name a configured backend. Fastly does not allow
 *    an arbitrary fetch; the service needs a backend declared for the
 *    ingestion host, which fastly.toml does, and the fetch names it.
 *
 * 3. The client IP comes from the platform rather than a header.
 *
 * 4. HTML injection uses the core's streaming injectIntoHead, because Fastly
 *    has no HTMLRewriter. See that function for what it does and does not
 *    promise -- it is a string scan, not a parser.
 */

/// <reference types="@fastly/js-compute" />

/** The backend name declared in fastly.toml for the ingestion endpoint. */
const BACKEND_NAME = "zeroconfig_router";
/** The backend name for the customer's own origin. */
const ORIGIN_NAME = "origin";

function toNeutral(request, url, bodyText, clientIp) {
  return {
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    host: url.host,
    header: function (name) {
      return request.headers.get(name);
    },
    bodyText: bodyText,
    clientIp: clientIp,
  };
}

function jsonResponse(body, status, cacheSeconds) {
  var headers = { "Content-Type": "application/json" };
  if (cacheSeconds) headers["Cache-Control"] = "public, max-age=" + cacheSeconds;
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}

function forward(task) {
  return fetch(task.url, {
    method: "POST",
    headers: task.headers,
    body: task.body,
    backend: BACKEND_NAME,
  });
}

async function runDecision(decision, request) {
  if (decision.action === "serve-script") {
    return new Response(decision.body, {
      headers: {
        "Content-Type": decision.contentType,
        "Cache-Control": "public, max-age=" + decision.cacheSeconds,
      },
    });
  }

  if (decision.action === "reject") return jsonResponse(decision.body, decision.status);

  if (decision.action === "relay") {
    var res;
    try {
      res = await forward(decision.forward);
    } catch (e) {
      return jsonResponse(decision.fallback, 200);
    }
    if (!res.ok) return jsonResponse(decision.fallback, 200);
    var body;
    try {
      body = await res.json();
    } catch (e2) {
      body = decision.fallback;
    }
    return jsonResponse(body, 200, decision.cacheSeconds);
  }

  // Awaited, unlike Cloudflare: there is no waitUntil here, so not awaiting
  // means the instance can be torn down with the forward unsent. The browser
  // waits for the round trip; the conversion is not lost.
  //
  // A failed forward still answers 202. The page has already done its part and
  // there is nothing useful it could do with the error, and reporting failure
  // would only invite the script to retry into a backend that is already
  // struggling.
  if (decision.action === "accept") {
    try {
      await forward(decision.forward);
    } catch (e) {
      // Swallowed on purpose; see above.
    }
    return jsonResponse(decision.body, decision.status);
  }

  var originResponse = await fetch(request, { backend: ORIGIN_NAME });
  // Set from here, not from the page: Safari caps a cookie written through
  // document.cookie, and does not cap one sent as a header by the origin.
  for (var i = 0; i < decision.setCookies.length; i++) {
    originResponse.headers.append("Set-Cookie", decision.setCookies[i]);
  }
  if (decision.injectIntoHead) {
    try {
      return injectIntoHead(originResponse, decision.injectIntoHead);
    } catch (e) {
      return originResponse;
    }
  }
  return originResponse;
}

addEventListener("fetch", function (event) {
  event.respondWith(
    (async function () {
      var request = event.request;
      try {
        var url = new URL(request.url);

        // Read the body only for paths that are ours: a body can be read once,
        // so reading it for pass-through traffic would consume the customer's
        // own form uploads.
        var bodyText = null;
        if (request.method === "POST" && isCollectorPath(url.pathname, CONFIG.prefix)) {
          try {
            bodyText = await request.text();
          } catch (e) {
            bodyText = null;
          }
        }

        var clientIp = null;
        try {
          clientIp = event.client ? event.client.address : null;
        } catch (e) {
          clientIp = null;
        }

        var decision = decide(toNeutral(request, url, bodyText, clientIp), CONFIG);
        return await runDecision(decision, request);
      } catch (e) {
        // This service fronts every request to the customer's domain, so a
        // throw here must not replace their site with an error page.
        try {
          return await fetch(request, { backend: ORIGIN_NAME });
        } catch (e2) {
          return new Response("Upstream unavailable", { status: 502 });
        }
      }
    })(),
  );
});
