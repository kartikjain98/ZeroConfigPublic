/**
 * nginx + njs adapter.
 *
 * Concatenated after the core at build time, so the core's functions are in
 * scope. CONFIG is injected above both by the build.
 *
 * HOW THIS DIFFERS FROM THE CDN TARGETS
 *
 * 1. nginx, not the EdgeWorker, decides what reaches this code. The other
 *    targets sit in front of every request and route internally; here the
 *    location blocks in nginx.conf do the routing, and this handler sees only
 *    the collector's own paths. The "origin" decision is therefore an internal
 *    redirect to a named location rather than a fetch -- nginx is already the
 *    reverse proxy, so asking it to proxy is both cheaper and more correct
 *    than making an outbound request to ourselves.
 *
 * 2. HTML injection is not done here at all. nginx has sub_filter, which is C
 *    and streams, and is strictly better than anything njs could do to a
 *    response body. See nginx.conf.
 *
 * 3. There is no waitUntil and no fire-and-forget. njs ties promises to the
 *    request, so every forward is awaited. The visitor pays the round trip.
 *
 * 4. ngx.fetch needs a resolver and, for https, a trusted certificate -- both
 *    in nginx.conf. Without them the forward fails at runtime with no hint
 *    that configuration is the cause, which is why the README leads with it.
 */

/** njs exposes request headers as a case-insensitive object, not a Map. */
function headerReader(r) {
  return function (name) {
    var value = r.headersIn[name];
    if (value === undefined || value === null || value === "") return null;
    // A repeated header arrives as a comma-joined string, or an array on some
    // versions. Either way the first value is the one we want.
    if (Array.isArray(value)) return value.length ? value[0] : null;
    return value;
  };
}

function toNeutral(r, bodyText) {
  return {
    method: r.method,
    // r.uri is the normalised path with no query string, which is what the
    // core compares against.
    path: r.uri,
    // Always "" in practice: the collector's own endpoints are reached with
    // no query. Present so the request shape matches every other target's.
    query: (r.variables && r.variables.args) || "",
    host: r.headersIn["Host"] || "",
    header: headerReader(r),
    bodyText: bodyText,
    // The peer address. Behind another proxy or a CDN this is that proxy, so
    // nginx.conf has to set real_ip_header / set_real_ip_from for this to be
    // the visitor. Getting it wrong degrades every destination's match rate
    // and reports nothing, so the README spells it out.
    clientIp: r.remoteAddress || null,
  };
}

function sendJson(r, status, body, cacheSeconds) {
  r.headersOut["Content-Type"] = "application/json";
  if (cacheSeconds) r.headersOut["Cache-Control"] = "public, max-age=" + cacheSeconds;
  r.return(status, JSON.stringify(body));
}

function forward(task) {
  return ngx.fetch(task.url, {
    method: "POST",
    headers: task.headers,
    body: task.body,
  });
}

/**
 * The single entry point. Registered with js_content on the collector's four
 * paths; see nginx.conf.
 */
async function handler(r) {
  try {
    var bodyText = null;
    if (r.method === "POST" && isCollectorPath(r.uri, CONFIG.prefix)) {
      // requestText is the buffered body. It is undefined when nginx spooled
      // the body to a temporary file, which client_body_buffer_size in
      // nginx.conf is sized to prevent for bodies this small.
      bodyText = typeof r.requestText === "string" ? r.requestText : null;
    }

    var decision = decide(toNeutral(r, bodyText), CONFIG);

    if (decision.action === "serve-script") {
      r.headersOut["Content-Type"] = decision.contentType;
      r.headersOut["Cache-Control"] = "public, max-age=" + decision.cacheSeconds;
      r.return(200, decision.body);
      return;
    }

    if (decision.action === "reject") {
      sendJson(r, decision.status, decision.body);
      return;
    }

    if (decision.action === "relay") {
      var rules = decision.fallback;
      try {
        var res = await forward(decision.forward);
        if (res.ok) {
          try {
            rules = await res.json();
          } catch (e) {
            rules = decision.fallback;
          }
        }
      } catch (e2) {
        // No rules beats an error: the page captures nothing extra and keeps
        // working. A failing forward here is indistinguishable from an account
        // with no rules configured, which the conformance test calls out.
        rules = decision.fallback;
      }
      sendJson(r, 200, rules, decision.cacheSeconds);
      return;
    }

    if (decision.action === "accept") {
      try {
        await forward(decision.forward);
      } catch (e) {
        // The page has already done its part and could do nothing useful with
        // the error, and reporting failure would invite a retry into a backend
        // that is already struggling.
      }
      sendJson(r, decision.status, decision.body);
      return;
    }

    // Not one of ours. Only reachable if a location block is broader than the
    // four collector paths. Handing it to nginx's own proxy is both cheaper
    // and more correct than fetching ourselves.
    r.internalRedirect("@zc_origin");
  } catch (e) {
    // This sits in front of requests to the customer's site. A throw must not
    // become a 500 where the origin would have served the page.
    try {
      r.internalRedirect("@zc_origin");
    } catch (e2) {
      r.return(502);
    }
  }
}

/**
 * Click-id cookies, for nginx to add to the origin's response.
 *
 * WHY THIS IS NOT DONE IN THE HANDLER
 *
 * On this target nginx proxies normal page requests itself -- `location /`
 * goes straight to the origin and njs is only reached on the four collector
 * paths. So the handler never sees a landing request, and the one it does see
 * ends in internalRedirect, after which response headers come from the named
 * location rather than from here.
 *
 * nginx therefore asks for the values instead, through js_set, and adds them
 * with add_header. One variable per possible click id because add_header
 * emits a single value per directive, and Set-Cookie cannot be combined.
 * nginx skips a header whose value is empty, so the unused ones cost nothing.
 */
function clickCookieAt(r, index) {
  try {
    // r.variables.args is the raw query string, or undefined when there is
    // none. njs has no URLSearchParams worth relying on, which is why the
    // core parses the string itself.
    var args = (r.variables && r.variables.args) || "";
    var cookies = clickIdCookies(args, CONFIG.cookieDomain, Date.now());
    return cookies.length > index ? cookies[index] : "";
  } catch (e) {
    // A failure here must not stop the page being served. No cookie means a
    // click id captured by the script instead, which is the old behaviour.
    return "";
  }
}

export default {
  handler: handler,
  clickCookie0: function (r) {
    return clickCookieAt(r, 0);
  },
  clickCookie1: function (r) {
    return clickCookieAt(r, 1);
  },
  clickCookie2: function (r) {
    return clickCookieAt(r, 2);
  },
  clickCookie3: function (r) {
    return clickCookieAt(r, 3);
  },
};
