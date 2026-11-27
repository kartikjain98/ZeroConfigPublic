/**
 * AWS Lambda@Edge adapter (viewer-request trigger).
 *
 * Concatenated after the core at build time, so the core's functions are in
 * scope. CONFIG is injected above both by the build.
 *
 * THIS TARGET IS COLLECT-ONLY, AND THAT IS THE RIGHT ANSWER
 *
 * The other collectors inject the script tag into <head> for you. This one
 * cannot, and should not pretend to. A viewer-request trigger never sees a
 * response body at all, and the origin-response trigger that does sees it
 * buffered under a hard size cap -- so injection would work on small pages and
 * fail on exactly the large ones you cannot afford to break, which is worse
 * than not offering it. Put the tag in your own template; see the README.
 *
 * The upside is that normal traffic costs almost nothing here: for anything
 * that is not a collector path this function returns the request untouched and
 * CloudFront proceeds as if it were not there. No proxying, no body handling.
 *
 * WHAT ELSE IS DIFFERENT
 *
 * 1. The event is CloudFront's, not a Request. Headers are a lowercase-keyed
 *    object of {key, value} arrays, the path is request.uri, and the visitor's
 *    address is request.clientIp -- already resolved, so no header plumbing
 *    and no trusted-proxy question.
 *
 * 2. A request body arrives base64-encoded and ONLY when "Include Body" is
 *    enabled on the Lambda association. Without it, request.body is absent and
 *    every event posts as malformed. It is capped at 40 KB on a viewer
 *    request, and a larger one arrives with inputTruncated set, which this
 *    treats as no body rather than parsing a half-event.
 *
 * 3. There is no waitUntil and no environment variables. Pending work is
 *    frozen the moment the response is returned, so every forward is awaited;
 *    and config cannot come from the environment, so it is compiled in, which
 *    is what every target here does anyway.
 */

/** CloudFront headers: { 'sec-fetch-site': [{ key, value }] }. */
function headerReader(headers) {
  return function (name) {
    var entry = headers[name.toLowerCase()];
    if (!entry || !entry.length) return null;
    var value = entry[0].value;
    return value === undefined || value === "" ? null : value;
  };
}

/**
 * The request body, or null.
 *
 * Absent when "Include Body" is off, and truncated when the request exceeded
 * CloudFront's cap. A truncated body is treated as no body: parsing half an
 * event would either fail as malformed or, worse, succeed with fields missing.
 */
function readBody(request) {
  var body = request.body;
  if (!body || typeof body.data !== "string" || body.data === "") return null;
  if (body.inputTruncated) return null;
  if (body.encoding === "base64") {
    try {
      return Buffer.from(body.data, "base64").toString("utf8");
    } catch (e) {
      return null;
    }
  }
  return body.data;
}

function toNeutral(request) {
  var header = headerReader(request.headers);
  return {
    method: request.method,
    // Already the path alone; querystring is a separate field.
    path: request.uri,
    // CloudFront hands it over separately, already without the "?".
    //
    // The core will return click-id cookies to set from it, and THIS TARGET
    // CANNOT SET THEM: a viewer-request trigger returns the request, not the
    // response, so there is no response here to attach a header to. Passing
    // the query anyway keeps the request shape identical across targets and
    // keeps the decision in one place; the adapter simply ignores that part
    // of it, which is also true of injectIntoHead on this platform. See the
    // README -- a visitor arriving on Safari therefore keeps the capped
    // cookie the page writes.
    query: request.querystring || "",
    host: header("host") || "",
    header: header,
    bodyText: readBody(request),
    // Resolved by CloudFront, so unlike nginx there is no trusted-proxy
    // question and no header to misconfigure.
    clientIp: request.clientIp || null,
  };
}

/** A generated response, in the shape CloudFront expects back. */
function cloudFrontResponse(status, contentType, body, cacheSeconds) {
  var headers = {
    "content-type": [{ key: "Content-Type", value: contentType }],
  };
  if (cacheSeconds) {
    headers["cache-control"] = [{ key: "Cache-Control", value: "public, max-age=" + cacheSeconds }];
  }
  return {
    status: String(status),
    statusDescription: "OK",
    headers: headers,
    body: body,
    bodyEncoding: "text",
  };
}

function jsonResponse(status, body, cacheSeconds) {
  return cloudFrontResponse(status, "application/json", JSON.stringify(body), cacheSeconds);
}

async function forward(task) {
  return await fetch(task.url, {
    method: "POST",
    headers: task.headers,
    body: task.body,
  });
}

export const handler = async (event) => {
  var request = event.Records[0].cf.request;

  try {
    var decision = decide(toNeutral(request), CONFIG);

    if (decision.action === "serve-script") {
      // A generated viewer-request response is capped at 40 KB. The minified
      // client script is a few kilobytes, so there is room -- but it is a hard
      // cap, and the README says so rather than leaving it to be discovered.
      return cloudFrontResponse(200, decision.contentType, decision.body, decision.cacheSeconds);
    }

    if (decision.action === "reject") return jsonResponse(decision.status, decision.body);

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
        // No rules beats an error: the page captures nothing extra and works.
        rules = decision.fallback;
      }
      return jsonResponse(200, rules, decision.cacheSeconds);
    }

    // Awaited: pending work is frozen once the response is returned, so a
    // forward that was started and not awaited is a conversion thrown away.
    if (decision.action === "accept") {
      try {
        await forward(decision.forward);
      } catch (e) {
        // The page has already done its part and could do nothing useful with
        // the error, and reporting failure would invite a retry into a backend
        // that is already struggling.
      }
      return jsonResponse(decision.status, decision.body);
    }

    // Not ours. Returning the request unchanged lets CloudFront carry on
    // exactly as if this function were not attached, which is both the
    // cheapest and the least surprising thing to do.
    return request;
  } catch (e) {
    // This runs in front of requests to the customer's site. Returning the
    // request means the visitor gets their page; throwing would give them a
    // CloudFront error instead.
    return request;
  }
};
