/**
 * Akamai EdgeWorkers adapter.
 *
 * Concatenated after the core at build time, so the core's functions are in
 * scope. CONFIG is injected above both by the build.
 *
 * FOUR CONSTRAINTS SHAPE THIS FILE, AND THEY ARE NOT STYLISTIC
 *
 * 1. A request body can be read ONLY in responseProvider. The docs mark
 *    request.text(), .json() and .body as available in that handler alone, and
 *    say nothing about reading a POST body in onClientRequest. The collector's
 *    two POST endpoints therefore have to live in responseProvider, which is
 *    why this file exports that and nothing else.
 *
 * 2. A subrequest must target a domain served by Akamai. Without an associated
 *    delivery product the subrequest fails with 400, so httpRequest CANNOT
 *    call the ZeroConfig ingestion endpoint directly. The customer adds a
 *    Property Manager rule that forwards one path on their own domain to the
 *    ingestion host, and CONFIG.backendUrl is that RELATIVE path. Relative
 *    URLs resolve against the parent request, which keeps the call on the
 *    customer's Akamai property where subrequests are allowed. See the README;
 *    without that rule nothing forwards and the failure is a 400 nobody sees.
 *
 * 3. Header values in httpRequest options are ARRAYS, not strings. The core
 *    produces a plain string map, so it is converted below. Passing strings
 *    here is the kind of mistake that looks fine and sends no headers.
 *
 * 4. There is no waitUntil. Akamai documents fire-and-forget -- an httpRequest
 *    that is not awaited, which the service then tries to finish within the
 *    subrequest timeout -- but only for onClientRequest, and it reports no
 *    failures. Since the body forces us into responseProvider anyway, every
 *    forward here is awaited. responseProvider has seconds of wall time, so
 *    there is room; the visitor pays the round trip, and no conversion is
 *    dropped by a promise nobody waited for.
 */

import { createResponse } from "create-response";
import { httpRequest } from "http-request";
import { HtmlRewritingStream } from "html-rewriter";

/** httpRequest wants every header value wrapped in an array. */
function toAkamaiHeaders(headers) {
  var out = {};
  for (var name in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, name)) out[name] = [headers[name]];
  }
  return out;
}

/**
 * Akamai documents request.path as the path, but the core compares paths
 * exactly, so a query string riding along would make every endpoint stop
 * matching and the collector would silently serve the origin instead. Split
 * defensively: it costs nothing and the failure it prevents is total.
 */
function pathOf(request) {
  var path = request.path || "/";
  var q = path.indexOf("?");
  return q === -1 ? path : path.slice(0, q);
}

function toNeutral(request, bodyText) {
  return {
    method: request.method,
    path: pathOf(request),
    // request.query is the raw query string on EdgeWorkers.
    //
    // As on Lambda@Edge, the core will return click-id cookies and this
    // adapter does not set them: onClientRequest has no response, and the
    // response path here is responseProvider, which only runs for the
    // collector's own paths. Setting them would need an onClientResponse
    // handler enabled on the site's normal traffic -- a Property Manager
    // change on every page, on the one target that has never been run. See
    // the README.
    query: request.query || "",
    host: request.host,
    header: function (name) {
      var value = request.getHeader(name);
      // getHeader returns an array of values, or undefined.
      if (!value) return null;
      return Array.isArray(value) ? (value.length ? value[0] : null) : value;
    },
    bodyText: bodyText,
    // Documented as available in every handler, so no header plumbing and no
    // Property Manager prerequisite for the one field that silently degrades
    // every destination's match rate when it is missing.
    clientIp: request.clientIp || null,
  };
}

function jsonResponse(body, status, cacheSeconds) {
  var headers = { "Content-Type": ["application/json"] };
  if (cacheSeconds) headers["Cache-Control"] = ["public, max-age=" + cacheSeconds];
  return createResponse(status, headers, JSON.stringify(body));
}

function forward(task) {
  return httpRequest(task.url, {
    method: "POST",
    headers: toAkamaiHeaders(task.headers),
    body: task.body,
  });
}

export async function responseProvider(request) {
  try {
    // Read the body only for paths that are ours. A body can be read once, and
    // reading it for traffic merely passing through would consume the
    // customer's own form uploads.
    var bodyText = null;
    if (request.method === "POST" && isCollectorPath(pathOf(request), CONFIG.prefix)) {
      try {
        bodyText = await request.text();
      } catch (e) {
        bodyText = null;
      }
    }

    var decision = decide(toNeutral(request, bodyText), CONFIG);

    if (decision.action === "serve-script") {
      // A string body is capped at 16 KB by createResponse. The minified
      // client script is a few kilobytes, so this is comfortable today -- but
      // it is a ceiling, not a soft limit, and it belongs in the README rather
      // than only here. A stream body has no limit and is the escape hatch if
      // the script ever approaches it; it is not used now because it would
      // mean importing a streams module this adapter has no other need for,
      // and an import that does not resolve takes the whole bundle down.
      return createResponse(
        200,
        {
          "Content-Type": [decision.contentType],
          "Cache-Control": ["public, max-age=" + decision.cacheSeconds],
        },
        decision.body,
      );
    }

    if (decision.action === "reject") return jsonResponse(decision.body, decision.status);

    if (decision.action === "relay") {
      var relayed;
      try {
        relayed = await forward(decision.forward);
      } catch (e) {
        return jsonResponse(decision.fallback, 200);
      }
      if (!relayed.ok) return jsonResponse(decision.fallback, 200);
      var rules;
      try {
        rules = await relayed.json();
      } catch (e2) {
        rules = decision.fallback;
      }
      return jsonResponse(rules, 200, decision.cacheSeconds);
    }

    // Awaited, not fired and forgotten: see constraint 4 at the top.
    if (decision.action === "accept") {
      try {
        await forward(decision.forward);
      } catch (e) {
        // The page has already done its part and could do nothing useful with
        // the error, and reporting failure would invite a retry into a backend
        // that is already struggling.
      }
      return jsonResponse(decision.body, decision.status);
    }

    // Not one of ours. Only reachable if the EdgeWorker was enabled on more
    // than the collector paths -- see the README, which recommends against it
    // because a responseProvider response is served uncompressed.
    var origin = await httpRequest(pathOf(request));
    if (!origin.ok) {
      return createResponse(origin.status, {}, "");
    }
    var contentType = origin.getHeader("Content-Type");
    var isHtml = contentType && String(contentType).indexOf("text/html") !== -1;
    if (!decision.injectIntoHead || !isHtml) {
      return createResponse(200, {}, origin.body);
    }
    // Akamai has a real streaming parser, so the core's string-scanning
    // injector is not used here. append() on head lands just before </head>.
    var rewriter = new HtmlRewritingStream();
    rewriter.onElement("head", function (el) {
      el.append(decision.injectIntoHead);
    });
    return createResponse(200, {}, origin.body.pipeThrough(rewriter));
  } catch (e) {
    // This sits in front of requests to the customer's site. A throw must not
    // become an error page: responseProvider failing hands the request to the
    // origin, which is the right fallback, so re-throwing is better than
    // inventing a response. Returning a 500 here would be worse than failing.
    throw e;
  }
}
