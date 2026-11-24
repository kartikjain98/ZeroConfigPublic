// FROZEN REFERENCE -- the generated Cloudflare worker as it was deployed
// before the portable core replaced it, rendered with fixed test values.
//
// Kept so scripts/test-collector-parity.ts can keep proving that the core
// answers every request exactly as the implementation that ran on live
// customer domains did. The point of a frozen fixture is that it does NOT
// track the source: if a change to the core alters any observable behaviour,
// the parity run says so instead of the difference reaching a customer.
//
// Change this file only to record a behaviour change that was decided on
// purpose, and say which in the commit.

const BACKEND_URL = "https://example.supabase.co/functions/v1/zeroconfig-router";
const ACCOUNT_ID = "11111111-2222-4333-8444-555555555555";
const SIGNATURE = "v1.1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COLLECTOR = "cloudflare/1.0.0";
const PREFIX = "abcdef012345";
const SCRIPT_PATH = "/assets/js/abcdef012345.js";
const CLIENT_SCRIPT = "/* client script */";

function prefixPath(kind) {
  return "/" + PREFIX + "/" + kind;
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function str(value, max) {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// The collection endpoints are reachable by anyone who reads the injected
// script, so the path is not a secret and was never meant to be one. What the
// path cannot do is stop a forged conversion being posted straight to this
// worker, which would then sign it and have the router accept it -- enough to
// poison an advertiser's optimisation on purpose.
//
// Both POST endpoints are only ever called by our own script, from a page on
// this same origin, with fetch(). Every current browser labels that request
// Sec-Fetch-Site: same-origin, and a POST carries Origin even where
// Sec-Fetch-* is not supported, so requiring one of the two costs no real
// traffic. It does not stop an attacker who sets the headers himself; it
// removes the one-line version, and the router's own ceiling catches the rest.
function sameOriginOnly(request, url) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

export default {
  // This worker sits in front of every request to the customer's domain, so an
  // uncaught throw would replace their site with a Cloudflare error page. Any
  // failure here falls back to the untouched origin response: tracking is worth
  // losing, the site is not.
  async fetch(request, env, ctx) {
    try {
      return await handle(request, ctx);
    } catch {
      try {
        return await fetch(request);
      } catch {
        return new Response("Upstream unavailable", { status: 502 });
      }
    }
  },
};

async function handle(request, ctx) {
  const url = new URL(request.url);

  if (url.pathname === SCRIPT_PATH) {
    return new Response(CLIENT_SCRIPT, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  // Plugin bridge rules for this account. Signed on this side so the browser
  // never carries the account signature, and cached briefly so a page load
  // does not cost a round trip to the backend every time.
  if (url.pathname === prefixPath("c") && request.method === "GET") {
    let res;
    try {
      res = await fetch(BACKEND_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ZeroConfig-Account": ACCOUNT_ID,
          "X-ZeroConfig-Signature": SIGNATURE,
          "X-ZeroConfig-Collector": COLLECTOR,
        },
        body: JSON.stringify({ config: true }),
      });
    } catch {
      // No rules beats an error page: the script simply captures nothing extra.
      return jsonResponse({ bridges: [], selectors: [] }, 200);
    }
    if (!res.ok) return jsonResponse({ bridges: [], selectors: [] }, 200);
    const body = await res.json().catch(() => ({ bridges: [], selectors: [] }));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
    });
  }

  // A message captured in listen mode, on its way to the dashboard.
  if (url.pathname === prefixPath("s") && request.method === "POST") {
    if (!sameOriginOnly(request, url)) return jsonResponse({ status: "forbidden" }, 403);
    let sample;
    try {
      sample = await request.json();
    } catch {
      return jsonResponse({ status: "invalid" }, 400);
    }
    if (!sample || typeof sample !== "object" || typeof sample.origin !== "string") {
      return jsonResponse({ status: "invalid" }, 400);
    }
    ctx.waitUntil(
      fetch(BACKEND_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ZeroConfig-Account": ACCOUNT_ID,
          "X-ZeroConfig-Signature": SIGNATURE,
          "X-ZeroConfig-Collector": COLLECTOR,
        },
        body: JSON.stringify({
          sample: {
            origin: sample.origin,
            payload: sample.payload,
            page_url: str(sample.page_url, 2000),
          },
        }),
      }),
    );
    return jsonResponse({ status: "accepted" }, 202);
  }

  if (url.pathname === prefixPath("e") && request.method === "POST") {
    if (!sameOriginOnly(request, url)) return jsonResponse({ status: "forbidden" }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ status: "invalid" }, 400);
    }
    if (!body || typeof body !== "object") return jsonResponse({ status: "invalid" }, 400);

    const userData = body.user_data && typeof body.user_data === "object" ? body.user_data : {};
    const event = {
      event_name: str(body.event_name, 100),
      event_id: str(body.event_id, 100),
      url: str(body.url, 2000),
      referrer: str(body.referrer, 2000),
      user_data: { email: str(userData.email, 320), phone: str(userData.phone, 40) },
      custom_data: body.custom_data && typeof body.custom_data === "object" ? body.custom_data : {},
      consent: body.consent && typeof body.consent === "object" ? body.consent : null,
      // The browser sends Sec-GPC on the request itself, so the opt-out is
      // caught even when the page script could not read navigator.
      gpc: request.headers.get("sec-gpc") === "1",
      gclid: readCookie(request, "_zc_gclid"),
      // The Insight Tag writes li_fat_id itself; ours is the fallback.
      li_fat_id: readCookie(request, "_zc_li_fat_id") || readCookie(request, "li_fat_id"),
      // Meta's own pixel writes _fbc; ours is the fallback when it isn't there.
      fbc: readCookie(request, "_fbc") || readCookie(request, "_zc_fbc"),
      fbp: readCookie(request, "_fbp"),
      // ChatGPT Ads: OpenAI's pixel writes __oppref, ours is the fallback.
      // __obref only exists where their pixel is installed.
      oppref: readCookie(request, "__oppref") || readCookie(request, "_zc_oppref"),
      obref: readCookie(request, "__obref"),
      client_ip: request.headers.get("cf-connecting-ip"),
      user_agent: request.headers.get("user-agent"),
    };
    if (!event.event_name) return jsonResponse({ status: "invalid" }, 400);

    ctx.waitUntil(
      fetch(BACKEND_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ZeroConfig-Account": ACCOUNT_ID,
          "X-ZeroConfig-Signature": SIGNATURE,
          "X-ZeroConfig-Collector": COLLECTOR,
        },
        body: JSON.stringify({ event }),
      }),
    );

    return jsonResponse({ status: "accepted" }, 202);
  }

  const response = await fetch(request);
  if ((response.headers.get("Content-Type") || "").includes("text/html")) {
    try {
      return new HTMLRewriter()
        .on("head", {
          element(e) {
            e.append('<script src="' + SCRIPT_PATH + '" async></script>', { html: true });
          },
        })
        .transform(response);
    } catch {
      // Malformed markup is the site's business, not a reason to break it.
      return response;
    }
  }
  return response;
}
