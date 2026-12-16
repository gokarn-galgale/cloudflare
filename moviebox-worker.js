/**
 * StreamProxy Everywhere - Cloudflare Worker JS (TiviMate & Video Playback Edition)
 *
 * Endpoints:
 *   GET /                 -> Interactive Web UI & TiviMate Link Builder
 *   GET /health           -> Health check JSON
 *   GET /proxy?url=...    -> Universal Video / HLS (.m3u8) / MP4 / TS Stream Proxy (with Range seeking)
 *   GET /m3u?url=...      -> TiviMate / IPTV M3U Playlist Rewriter (#EXTVLCOPT & |User-Agent=...)
 *
 * Optional Cloudflare Environment Variable:
 *   AUTH_KEY              -> If set, requires ?key=<AUTH_KEY> (or X-Proxy-Key header)
 */

const DEFAULT_AUTH_KEY = "";
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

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
      return jsonResponse({ ok: true, service: "StreamProxy-Worker", version: "1.0.0" });
    }
    if (path === "/" || path === "") {
      if (reqUrl.searchParams.has("url")) {
        // falls through to auth + proxy
      } else {
        return new Response(renderHomeHtml(reqUrl.origin), {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS },
        });
      }
    }

    const requiredKey = (env && env.AUTH_KEY) ? String(env.AUTH_KEY) : DEFAULT_AUTH_KEY;
    const providedKey = reqUrl.searchParams.get("key")
      || reqUrl.searchParams.get("token")
      || request.headers.get("X-Proxy-Key")
      || "";

    if (requiredKey && providedKey !== requiredKey) {
      return jsonResponse({ error: "Unauthorized: invalid or missing proxy key" }, 401);
    }

    if (path === "/proxy" || (path === "/" && reqUrl.searchParams.has("url"))) {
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
  if (pipeIdx === -1) return { cleanUrl: rawUrl.trim(), headers: {} };
  const cleanUrl = rawUrl.slice(0, pipeIdx).trim();
  const paramStr = rawUrl.slice(pipeIdx + 1);
  const headers = {};
  for (const part of paramStr.split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = decodeURIComponent(part.slice(0, eq).trim()).toLowerCase();
      const v = decodeURIComponent(part.slice(eq + 1).trim());
      if (k === "user-agent" || k === "ua") headers.ua = v;
      else if (k === "referer" || k === "referrer" || k === "ref") headers.ref = v;
      else if (k === "origin") headers.origin = v;
      else if (k === "cookie") headers.cookie = v;
    }
  }
  return { cleanUrl, headers };
}

function extractRequestMeta(reqUrl) {
  const rawTarget = reqUrl.searchParams.get("url") || "";
  const parsed = parsePipeUrl(rawTarget);
  return {
    targetUrl: parsed.cleanUrl,
    ua: reqUrl.searchParams.get("ua") || parsed.headers.ua || "",
    ref: reqUrl.searchParams.get("ref") || reqUrl.searchParams.get("referer") || parsed.headers.ref || "",
    origin: reqUrl.searchParams.get("origin") || parsed.headers.origin || "",
    cookie: reqUrl.searchParams.get("cookie") || parsed.headers.cookie || "",
  };
}

function buildUpstreamHeaders(clientRequest, meta) {
  const headers = new Headers();
  headers.set("User-Agent", meta.ua || clientRequest.headers.get("User-Agent") || DEFAULT_UA);
  if (meta.ref) headers.set("Referer", meta.ref);
  if (meta.origin) headers.set("Origin", meta.origin);
  if (meta.cookie) headers.set("Cookie", meta.cookie);
  for (const h of ["Range", "If-Range", "If-Modified-Since", "Accept", "Accept-Language"]) {
    const val = clientRequest.headers.get(h);
    if (val) headers.set(h, val);
  }
  if (!headers.has("Accept")) headers.set("Accept", "*/*");
  return headers;
}

async function fetchWithRedirects(url, method, headers, maxHops = 5) {
  let currentUrl = url;
  for (let i = 0; i <= maxHops; i++) {
    const resp = await fetch(currentUrl, { method, headers, redirect: "manual" });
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
  if (!meta.targetUrl || !/^https?:\/\//i.test(meta.targetUrl)) {
    return jsonResponse({ error: "Missing or invalid ?url= parameter" }, 400);
  }
  const upstreamHeaders = buildUpstreamHeaders(request, meta);
  let result;
  try {
    const method = request.method === "HEAD" ? "HEAD" : "GET";
    result = await fetchWithRedirects(meta.targetUrl, method, upstreamHeaders);
  } catch (err) {
    return jsonResponse({ error: "Upstream fetch failed: " + err.message }, 502);
  }
  const { resp, finalUrl } = result;
  const contentType = (resp.headers.get("Content-Type") || "").toLowerCase();
  const cleanPath = finalUrl.split("?")[0].toLowerCase();
  const looksLikeM3u8 = contentType.includes("mpegurl") || contentType.includes("m3u8") || cleanPath.endsWith(".m3u8") || cleanPath.endsWith(".m3u");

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
    return new Response(text, { status: resp.status, headers: buildPassthroughHeaders(resp.headers) });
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
    if (!trimmed) { out.push(line); continue; }
    if (trimmed.startsWith("#")) {
      if (trimmed.includes('URI="')) {
        line = line.replace(/URI="([^"]+)"/g, (_, rawUri) => {
          try {
            const abs = new URL(rawUri, baseUrl).toString();
            return `URI="${buildProxyLink(workerOrigin, abs, meta, key)}"`;
          } catch { return `URI="${rawUri}"`; }
        });
      }
      out.push(line);
      continue;
    }
    try {
      const absUrl = new URL(trimmed, baseUrl).toString();
      out.push(buildProxyLink(workerOrigin, absUrl, meta, key));
    } catch { out.push(line); }
  }
  return out.join("\n");
}

async function handleM3uRewrite(request, reqUrl, providedKey) {
  const meta = extractRequestMeta(reqUrl);
  if (!meta.targetUrl || !/^https?:\/\//i.test(meta.targetUrl)) {
    return jsonResponse({ error: "Missing or invalid ?url= parameter for /m3u" }, 400);
  }
  const upstreamHeaders = buildUpstreamHeaders(request, meta);
  let result;
  try {
    result = await fetchWithRedirects(meta.targetUrl, "GET", upstreamHeaders);
  } catch (err) {
    return jsonResponse({ error: "M3U fetch failed: " + err.message }, 502);
  }
  const { resp, finalUrl } = result;
  if (!resp.ok) return new Response(resp.body, { status: resp.status, headers: CORS_HEADERS });

  const lines = (await resp.text()).split(/\r?\n/);
  const out = [];
  let pendingUa = meta.ua, pendingRef = meta.ref, pendingOrigin = meta.origin, pendingCookie = meta.cookie;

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
      out.push(line); continue;
    }
    if (!trimmed || trimmed.startsWith("#")) { out.push(line); continue; }
    const parsed = parsePipeUrl(trimmed);
    let absUrl = parsed.cleanUrl;
    try { absUrl = new URL(parsed.cleanUrl, finalUrl).toString(); } catch {}
    out.push(buildProxyLink(reqUrl.origin, absUrl, {
      ua: parsed.headers.ua || pendingUa,
      ref: parsed.headers.ref || pendingRef,
      origin: parsed.headers.origin || pendingOrigin,
      cookie: parsed.headers.cookie || pendingCookie,
    }, providedKey));
    pendingUa = meta.ua; pendingRef = meta.ref; pendingOrigin = meta.origin; pendingCookie = meta.cookie;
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
  for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control", "ETag", "Last-Modified"]) {
    const val = upstreamHeaders.get(h);
    if (val) headers.set(h, val);
  }
  if (!headers.has("Accept-Ranges")) headers.set("Accept-Ranges", "bytes");
  return headers;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function renderHomeHtml(origin) {
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>StreamProxy Worker</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}.card{max-width:740px;margin:0 auto;background:#1e293b;border-radius:14px;padding:20px}input,select{width:100%;box-sizing:border-box;padding:10px;margin:6px 0;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#fff}button{padding:10px 16px;border:0;border-radius:8px;background:#0284c7;color:#fff;font-weight:600}pre{background:#020617;padding:12px;border-radius:8px;word-break:break-all;white-space:pre-wrap}</style></head><body><div class="card"><h2>StreamProxy Cloudflare Worker</h2><select id="m"><option value="m3u">TiviMate M3U (/m3u)</option><option value="proxy">Stream (/proxy)</option></select><input id="u" placeholder="Target M3U or Video URL"/><input id="ua" placeholder="User-Agent (optional)"/><input id="ref" placeholder="Referer (optional)"/><input id="k" placeholder="Auth Key (optional)"/><button onclick="g()">Build & Copy</button><pre id="o">${origin}/m3u?url=...</pre></div><script>function g(){const x=new URL('${origin}/'+m.value);x.searchParams.set('url',u.value.trim());if(ua.value)x.searchParams.set('ua',ua.value);if(ref.value)x.searchParams.set('ref',ref.value);if(k.value)x.searchParams.set('key',k.value);o.textContent=x;navigator.clipboard?.writeText(x.toString());}</script></body></html>`;
}
