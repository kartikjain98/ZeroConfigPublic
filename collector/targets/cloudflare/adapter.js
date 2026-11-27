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
