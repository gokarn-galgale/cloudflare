/**
 * StreamProxy Everywhere - Cloudflare Worker JS (TiviMate & Video Playback Edition)
 *
 * Endpoints:
 *   GET /                 -> Interactive Web UI & TiviMate Link Builder (or /?url=... proxy)
 *   GET /health           -> Health check JSON
 *   GET /proxy?url=...    -> Universal Video / HLS (.m3u8) / MP4 / TS Stream Proxy (with Range seeking)
 *   GET /m3u?url=...      -> TiviMate / IPTV M3U Playlist Rewriter (supports #EXTVLCOPT & |User-Agent=...)
 *
 * Optional Cloudflare Environment Variables:
 *   AUTH_KEY              -> If set, requires ?key=<AUTH_KEY> (or X-Proxy-Key header) on /proxy and /m3u
 */

const DEFAULT_AUTH_KEY = ""; // Optional: set here or via Cloudflare Worker env.AUTH_KEY
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const PROXY_CONTROL_KEYS = new Set(["url", "ua", "ref", "referer", "origin", "cookie", "key", "token"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type, Accept-Ranges",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname;

    if (path === "/health" || path === "/status") {
      return jsonResponse({ ok: true, service: "StreamProxy-Worker", version: "1.1.0" });
    }

    if ((path === "/" || path === "") && !reqUrl.searchParams.has("url")) {
      return new Response(renderHomeHtml(reqUrl.origin), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS },
      });
    }

    const requiredKey = (env && env.AUTH_KEY) ? String(env.AUTH_KEY) : DEFAULT_AUTH_KEY;
    const providedKey = reqUrl.searchParams.get("key")
      || reqUrl.searchParams.get("token")
      || request.headers.get("X-Proxy-Key")
      || "";

    if (requiredKey && providedKey !== requiredKey) {
      return jsonResponse({ error: "Unauthorized: invalid or missing proxy key" }, 401);
    }

    if (path === "/proxy" || ((path === "/" || path === "") && reqUrl.searchParams.has("url"))) {
      return handleVideoProxy(request, reqUrl, providedKey);
    }

    if (path === "/m3u") {
      return handleM3uRewrite(request, reqUrl, providedKey);
    }

    return jsonResponse({ error: "Not found. Use /proxy?url=... or /m3u?url=..." }, 404);
  },
};

function parsePipeUrl(rawUrl) {
  const pipeIdx = rawUrl.indexOf("|");
  if (pipeIdx === -1) {
    return { cleanUrl: rawUrl.trim(), headers: {} };
  }
  const cleanUrl = rawUrl.slice(0, pipeIdx).trim();
  const paramStr = rawUrl.slice(pipeIdx + 1);
  const headers = {};
  for (const part of paramStr.split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = safeDecode(part.slice(0, eq).trim()).toLowerCase();
      const v = safeDecode(part.slice(eq + 1).trim());
      if (k === "user-agent" || k === "ua") headers.ua = v;
      else if (k === "referer" || k === "referrer" || k === "ref") headers.ref = v;
      else if (k === "origin") headers.origin = v;
      else if (k === "cookie") headers.cookie = v;
    }
  }
  return { cleanUrl, headers };
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function extractRawTargetUrl(reqUrl) {
  let rawTarget = (reqUrl.searchParams.get("url") || "").trim();
  if (!rawTarget) return "";

  // Auto-decode once if caller double-encoded the URL (e.g. https%3A%2F%2F...)
  if (/^https?%3A%2F%2F/i.test(rawTarget)) {
    rawTarget = safeDecode(rawTarget).trim();
  }

  // Recover unencoded query parameters that belong to the target URL
  // e.g. /m3u?url=http://panel.example/get.php?username=a&password=b&type=m3u_plus
  const extraPairs = [];
  for (const [k, v] of reqUrl.searchParams.entries()) {
    if (!PROXY_CONTROL_KEYS.has(k.toLowerCase())) {
      extraPairs.push(`${k}=${v}`);
    }
  }
  if (extraPairs.length > 0 && rawTarget.includes("?")) {
    rawTarget = rawTarget + "&" + extraPairs.join("&");
  }
  return rawTarget;
}

function extractRequestMeta(reqUrl) {
  const rawTarget = extractRawTargetUrl(reqUrl);
  const parsed = parsePipeUrl(rawTarget);
  return {
    targetUrl: parsed.cleanUrl,
    ua: reqUrl.searchParams.get("ua") || parsed.headers.ua || "",
    ref: reqUrl.searchParams.get("ref") || reqUrl.searchParams.get("referer") || parsed.headers.ref || "",
    origin: reqUrl.searchParams.get("origin") || parsed.headers.origin || "",
    cookie: reqUrl.searchParams.get("cookie") || parsed.headers.cookie || "",
  };
}

function validateHttpUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch {
    return null;
  }
}

function buildUpstreamHeaders(clientRequest, meta) {
  const headers = new Headers();
  headers.set("User-Agent", meta.ua || clientRequest.headers.get("User-Agent") || DEFAULT_UA);
  if (meta.ref) headers.set("Referer", meta.ref);
  if (meta.origin) headers.set("Origin", meta.origin);
  if (meta.cookie) headers.set("Cookie", meta.cookie);

  const forwardList = ["Range", "If-Range", "If-Modified-Since", "Accept", "Accept-Language"];
  for (const h of forwardList) {
    const val = clientRequest.headers.get(h);
    if (val) headers.set(h, val);
  }
  if (!headers.has("Accept")) {
    headers.set("Accept", "*/*");
  }
  return headers;
}

function isRawIpHostname(hostname) {
  if (!hostname) return false;
  const h = hostname.replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  return h.includes(":");
}

async function fetchWithRedirects(url, method, headers, maxHops = 5) {
  let currentUrl = url;
  for (let i = 0; i <= maxHops; i++) {
    const parsed = new URL(currentUrl);
    if (isRawIpHostname(parsed.hostname)) {
      const err = new Error(
        `Cloudflare Error 1003: target host "${parsed.hostname}" is a raw IP address (Cloudflare Workers forbids fetch() to raw IPs). Use the Android APK proxy directly for IP-based streams, or point a domain DNS A record to this IP.`
      );
      err.code = "CF_1003_RAW_IP";
      err.hopUrl = currentUrl;
      throw err;
    }
    const resp = await fetch(currentUrl, {
      method,
      headers,
      redirect: "manual",
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("Location");
      if (!location) return { resp, finalUrl: currentUrl };
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return { resp, finalUrl: currentUrl };
  }
  throw new Error("Too many redirects");
}

async function checkUpstreamDnsOr530(resp, finalUrl) {
  if (resp.status !== 530 && resp.status !== 403) return null;
  const ct = (resp.headers.get("Content-Type") || "").toLowerCase();
  if (resp.status === 403 && !ct.includes("text/plain") && !ct.includes("text/html")) {
    return null;
  }
  const cloned = resp.clone();
  const body = await cloned.text().catch(() => "");
  if (resp.status === 403 && !body.includes("1003")) return null;

  const is1003 = body.includes("1003");
  const is1016 = body.includes("1016");
  return jsonResponse({
    error: is1003
      ? "Cloudflare Error 1003 (Direct IP Access Not Allowed)"
      : (is1016 ? "Cloudflare Error 1016 (Origin DNS Error)" : "Upstream returned Cloudflare HTTP 530 error"),
    targetUrl: finalUrl,
    hint: is1003
      ? "Cloudflare Workers cannot fetch raw IP addresses (including after a 302 redirect to an edge IP). Use the Android APK proxy directly (with Worker Relay OFF), or use a domain name."
      : "The target stream/M3U domain failed DNS resolution or has a broken CNAME on Cloudflare, or points to a private/local IP unreachable from Cloudflare Edge.",
    upstreamBody: body.slice(0, 300),
  }, 502);
}

function buildProxyLink(origin, targetUrl, meta, key) {
  const u = new URL(origin + "/proxy");
  u.searchParams.set("url", targetUrl);
  if (meta.ua) u.searchParams.set("ua", meta.ua);
  if (meta.ref) u.searchParams.set("ref", meta.ref);
  if (meta.origin) u.searchParams.set("origin", meta.origin);
  if (meta.cookie) u.searchParams.set("cookie", meta.cookie);
  if (key) u.searchParams.set("key", key);
  return u.toString();
}

async function handleVideoProxy(request, reqUrl, providedKey) {
  const meta = extractRequestMeta(reqUrl);
  const validTarget = validateHttpUrl(meta.targetUrl);
  if (!validTarget) {
    return jsonResponse({ error: "Missing or invalid ?url= parameter (must be http:// or https://)" }, 400);
  }

  const upstreamHeaders = buildUpstreamHeaders(request, meta);
  let result;
  try {
    const method = request.method === "HEAD" ? "HEAD" : "GET";
    result = await fetchWithRedirects(validTarget.toString(), method, upstreamHeaders);
  } catch (err) {
    return jsonResponse({
      error: "Upstream fetch failed: " + err.message,
      targetUrl: err.hopUrl || validTarget.toString(),
    }, 502);
  }

  const { resp, finalUrl } = result;
  const dnsErr = await checkUpstreamDnsOr530(resp, finalUrl);
  if (dnsErr) return dnsErr;

  const contentType = (resp.headers.get("Content-Type") || "").toLowerCase();
  const cleanPath = finalUrl.split("?")[0].toLowerCase();
  const looksLikeM3u8 =
    contentType.includes("mpegurl") ||
    contentType.includes("m3u8") ||
    cleanPath.endsWith(".m3u8") ||
    cleanPath.endsWith(".m3u");

  if (request.method !== "HEAD" && resp.ok && looksLikeM3u8) {
    const text = await resp.text();
    if (text.trimStart().startsWith("#EXTM3U")) {
      const rewritten = rewriteHlsPlaylist(text, finalUrl, reqUrl.origin, meta, providedKey);
      return new Response(rewritten, {
        status: resp.status,
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          ...CORS_HEADERS,
        },
      });
    }
    return new Response(text, {
      status: resp.status,
      headers: buildPassthroughHeaders(resp.headers),
    });
  }

  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: buildPassthroughHeaders(resp.headers),
  });
}

function rewriteHlsPlaylist(text, baseUrl, workerOrigin, meta, key) {
  const lines = text.split(/\r?\n/);
  const out = [];

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }

    if (trimmed.startsWith("#")) {
      if (trimmed.includes('URI="')) {
        line = line.replace(/URI="([^"]+)"/g, (_, rawUri) => {
          try {
            const abs = new URL(rawUri, baseUrl).toString();
            return `URI="${buildProxyLink(workerOrigin, abs, meta, key)}"`;
          } catch {
            return `URI="${rawUri}"`;
          }
        });
      }
      out.push(line);
      continue;
    }

    try {
      const absUrl = new URL(trimmed, baseUrl).toString();
      out.push(buildProxyLink(workerOrigin, absUrl, meta, key));
    } catch {
      out.push(line);
    }
  }

  return out.join("\n");
}

async function handleM3uRewrite(request, reqUrl, providedKey) {
  const meta = extractRequestMeta(reqUrl);
  const validTarget = validateHttpUrl(meta.targetUrl);
  if (!validTarget) {
    return jsonResponse({ error: "Missing or invalid ?url= parameter for /m3u" }, 400);
  }

  const upstreamHeaders = buildUpstreamHeaders(request, meta);
  let result;
  try {
    result = await fetchWithRedirects(validTarget.toString(), "GET", upstreamHeaders);
  } catch (err) {
    return jsonResponse({
      error: "M3U fetch failed: " + err.message,
      targetUrl: err.hopUrl || validTarget.toString(),
    }, 502);
  }

  const { resp, finalUrl } = result;
  const dnsErr = await checkUpstreamDnsOr530(resp, finalUrl);
  if (dnsErr) return dnsErr;

  if (!resp.ok) {
    return new Response(resp.body, { status: resp.status, headers: CORS_HEADERS });
  }

  const rawText = await resp.text();
  const lines = rawText.split(/\r?\n/);
  const out = [];

  let pendingUa = meta.ua;
  let pendingRef = meta.ref;
  let pendingOrigin = meta.origin;
  let pendingCookie = meta.cookie;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("#EXTVLCOPT:")) {
      const opt = trimmed.slice("#EXTVLCOPT:".length);
      const eq = opt.indexOf("=");
      if (eq > 0) {
        const k = opt.slice(0, eq).trim().toLowerCase();
        const v = opt.slice(eq + 1).trim();
        if (k === "http-user-agent") pendingUa = v;
        else if (k === "http-referrer" || k === "http-referer") pendingRef = v;
        else if (k === "http-origin") pendingOrigin = v;
      }
      out.push(line);
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }

    const parsed = parsePipeUrl(trimmed);
    let absUrl = parsed.cleanUrl;
    try {
      absUrl = new URL(parsed.cleanUrl, finalUrl).toString();
    } catch {
      // Keep as-is
    }

    const channelMeta = {
      ua: parsed.headers.ua || pendingUa,
      ref: parsed.headers.ref || pendingRef,
      origin: parsed.headers.origin || pendingOrigin,
      cookie: parsed.headers.cookie || pendingCookie,
    };

    out.push(buildProxyLink(reqUrl.origin, absUrl, channelMeta, providedKey));

    pendingUa = meta.ua;
    pendingRef = meta.ref;
    pendingOrigin = meta.origin;
    pendingCookie = meta.cookie;
  }

  return new Response(out.join("\n"), {
    status: 200,
    headers: {
      "Content-Type": "audio/x-mpegurl; charset=utf-8",
      "Content-Disposition": 'inline; filename="playlist.m3u"',
      "Cache-Control": "no-cache, no-store, must-revalidate",
      ...CORS_HEADERS,
    },
  });
}

function buildPassthroughHeaders(upstreamHeaders) {
  const headers = new Headers(CORS_HEADERS);
  const keep = [
    "Content-Type",
    "Content-Length",
    "Content-Range",
    "Accept-Ranges",
    "Cache-Control",
    "ETag",
    "Last-Modified",
  ];
  for (const h of keep) {
    const val = upstreamHeaders.get(h);
    if (val) headers.set(h, val);
  }
  if (!headers.has("Accept-Ranges")) {
    headers.set("Accept-Ranges", "bytes");
  }
  return headers;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function renderHomeHtml(origin) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>StreamProxy Worker — TiviMate & Video Proxy</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
    .card{max-width:760px;margin:0 auto;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:20px}
    h1{margin:0 0 8px;font-size:22px;color:#38bdf8}
    label{display:block;font-size:13px;color:#94a3b8;margin:12px 0 4px}
    input,select{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc}
    .row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    button{margin-top:14px;padding:10px 16px;border:0;border-radius:8px;background:#0284c7;color:#fff;font-weight:600;cursor:pointer}
    pre{background:#020617;padding:12px;border-radius:8px;overflow:auto;word-break:break-all;white-space:pre-wrap;border:1px solid #334155}
  </style>
</head>
<body>
  <div class="card">
    <h1>StreamProxy Cloudflare Worker</h1>
    <p>Ready for TiviMate M3U playlists, HLS (.m3u8), MP4 Range seeking & custom headers.</p>
    <label>Mode</label>
    <select id="mode">
      <option value="m3u">TiviMate M3U Playlist (/m3u)</option>
      <option value="proxy">Single Video / HLS Stream (/proxy)</option>
    </select>
    <label>Target URL</label>
    <input id="url" placeholder="https://example.com/playlist.m3u or video.m3u8" />
    <div class="row">
      <div><label>User-Agent (optional)</label><input id="ua" placeholder="TiviMate/4.7.0 or VLC" /></div>
      <div><label>Referer (optional)</label><input id="ref" placeholder="https://example.com/" /></div>
    </div>
    <div class="row">
      <div><label>Origin (optional)</label><input id="origin" placeholder="https://example.com" /></div>
      <div><label>Auth Key (if set)</label><input id="key" placeholder="optional secret key" /></div>
    </div>
    <button onclick="gen()">Generate Link & Copy</button>
    <pre id="out">${origin}/m3u?url=...</pre>
  </div>
  <script>
    function gen(){
      const m = document.getElementById('mode').value;
      const u = new URL('${origin}/' + m);
      u.searchParams.set('url', document.getElementById('url').value.trim());
      for (const id of ['ua','ref','origin','key']) {
        const v = document.getElementById(id).value.trim();
        if (v) u.searchParams.set(id, v);
      }
      document.getElementById('out').textContent = u.toString();
      navigator.clipboard?.writeText(u.toString());
    }
  </script>
</body>
</html>`;
}
