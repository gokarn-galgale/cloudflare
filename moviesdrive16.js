/* __FETCH_RETRY_PRELUDE__ v5 (webOS TV): the TV plugin fetch service
   intermittently returns status-0 transport failures, sometimes in
   host-specific dead windows lasting tens of seconds. Wrap the global
   fetch: retry a rejection or status-0 up to 4 attempts with SHORT
   spin pauses (0.3/0.9/2s, ~3.2s span, no timers exist in the guest).
   Longer window-spanning is left to the chain-retry postlude, which
   re-runs the whole provider chain seconds later. v3's ~31s ladder
   blew the per-provider budget on long chains; v4's instant retries
   all landed inside dead windows and regressed medium chains. */
(function () {
  try {
    var cur = (typeof fetch !== "undefined") ? fetch : null;
    if (!cur || cur.__nuvioRetry) return;
    var raw = cur;
    var PAUSES = [300, 900, 2000];
    function spin(ms) { var t = Date.now(); while (Date.now() - t < ms) {} }
    var wrapped = function (url, opts) {
      var tries = 0;
      var attempt = function () {
        tries++;
        return raw(url, opts).then(function (r) {
          if (r && r.status === 0 && tries < 4) { spin(PAUSES[tries - 1]); return attempt(); }
          return r;
        }, function (e) {
          if (tries < 4) { spin(PAUSES[tries - 1]); return attempt(); }
          throw e;
        });
      };
      return attempt();
    };
    wrapped.__nuvioRetry = true;
    try { fetch = wrapped; } catch (e) {}
    if (typeof globalThis !== "undefined") { try { globalThis.fetch = wrapped; } catch (e) {} }
  } catch (e) {}
})();



// MoviesDrive provider — rebuilt 2026-10-20 (moviesdrive2.js).
// The v1 file could never work in Nuvio: it never set global.getStreams,
// used AbortController and TextDecoder (absent in QuickJS), built HubCloud
// search queries from the site's own bloated link text ("Download Jawan –
// Netflix 2023 480p"), which makes HubCloud's fuzzy search return other
// movies, and filtered results against the site-parsed title "Jawan –
// Netflix", which no real filename can match.
// Flow now: dynamic domain (phisher98 domains.json first, urls.json
// fallback) -> Typesense search -> exact-title
// gate on the cleaned post title -> HubCloud search-recover API with a
// clean "{Title} {Year}" (or "{Title} S01E01") query -> hubcloud drive
// page -> gamerxyt page -> direct CDN links (workers.dev / PixelDrain / FSL).

var TMDB_KEY = "5f39fd16e987a9e3fce30d55cf09b438";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
var FALLBACK_DOMAINS = [
  "https://new6.moviesdrive.cyou",
  "https://new5.moviesdrive.cyou",
  "https://new5.moviesdrive.beer",
  "https://new3.moviesdrive.beer",
  "https://new2.moviesdrive.beer",
  "https://new1.moviesdrive.beer",
  "https://moviesdrives.cfd",
  "https://moviesdrives.mov",
];
var MAIN_URL = FALLBACK_DOMAINS[0];
var DISCOVERED_BASE = null;
// __SELF_HEALING__ v2 (2026-12-08, moviesdrive15.js): the site moved
// new5 -> new6.moviesdrive.cyou, but urls.json still lists new5 — and
// new5 now 302-redirect-loops to ITSELF (even a real browser gets
// ERR_TOO_MANY_REDIRECTS), so the old single-source resolve hung the
// whole chain until the 90s harness cap. Resolve the site domain from
// phisher98 domains.json ("moviesdrive" key) FIRST — it tracks the
// newN rotation faster — and use urls.json only if domains.json yields
// nothing. HubCloud host still comes from urls.json ("hubcloud" key);
// baked fallbacks (.cyou new6/new5, then .beer) are the last resort.
var DOMAINS_JSON_URL = "https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json";
var URLS_JSON_URL = "https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json";
var HUBCLOUD_BASE = "https://hubcloud.mov";
var HUBCLOUD_FALLBACK = "https://hubcloud.ist";

function fetchWithTimeout(url, options, timeoutMs) {
  options = options || {};
  options.headers = options.headers || {};
  if (!options.headers["User-Agent"]) options.headers["User-Agent"] = UA;
  return fetch(url, options);
}
function getText(url, headers, timeoutMs) {
  return fetchWithTimeout(url, { headers: headers || {} }, timeoutMs || 12000).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.text();
  });
}
function getJson(url, headers, timeoutMs) {
  return getText(url, headers, timeoutMs || 10000).then(function (t) {
    try { return JSON.parse(t); } catch (e) { return null; }
  });
}
function decodeHtml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(parseInt(n, 10)); });
}
function resolveDomain() {
  var fromDomains = false;
  return getJson(DOMAINS_JSON_URL, { Accept: "application/json" }, 8000)
    .catch(function () { return null; })
    .then(function (dj) {
      var d = dj && dj.moviesdrive;
      if (d && typeof d === "string" && d.indexOf("http") === 0) {
        MAIN_URL = d.replace(/\/+$/, "");
        fromDomains = true;
      }
      return getJson(URLS_JSON_URL, { Accept: "application/json" }, 8000)
        .catch(function () { return null; });
    })
    .then(function (j) {
      if (j) {
        // urls.json is only the fallback source: never let its (possibly
        // stale) moviesdrive entry overwrite the domains.json one.
        if (!fromDomains) {
          var d = j.moviesdrive;
          if (d && typeof d === "string" && d.indexOf("http") === 0) {
            MAIN_URL = d.replace(/\/+$/, "");
          }
        }
        var h = j.hubcloud;
        if (h && typeof h === "string" && h.indexOf("http") === 0) {
          HUBCLOUD_BASE = h.replace(/\/+$/, "");
        }
      }
      return MAIN_URL;
    })
    .catch(function () { return MAIN_URL; });
}

// ---------- exact-title gate (v3, shared design) ----------
var TITLE_NOISE = { the: 1, a: 1, an: 1, with: 1, season: 1, seasons: 1, episode: 1, episodes: 1, ep: 1,
  english: 1, hindi: 1, dub: 1, dubbed: 1, sub: 1, subbed: 1, subtitle: 1, subtitles: 1, subs: 1, multi: 1, audio: 1, complete: 1,
  hevc: 1, x264: 1, x265: 1, h264: 1, webdl: 1, hdtv: 1, bluray: 1, brrip: 1, hdrip: 1,
  "480p": 1, "720p": 1, "1080p": 1, "1440p": 1, "2160p": 1, "4k": 1, uhd: 1, hd: 1,
  watch: 1, download: 1, online: 1, sony: 1, yay: 1, uncensored: 1, uncut: 1, hungama: 1, tamil: 1, telugu: 1 };
var TAIL_JUNK = { mal: 1, ben: 1, jap: 1, kor: 1, chi: 1, eng: 1, hq: 1, dvdrip: 1, xvid: 1, aac: 1,
  proper: 1, repack: 1, extended: 1, unrated: 1, remastered: 1, dual: 1, web: 1, dl: 1 };
function isTailJunk(w) { return !!TAIL_JUNK[w] || /^\d{3,4}p$/.test(w) || /^\d+bit$/.test(w); }
var ACCENT_MAP = { "ā": "a", "á": "a", "à": "a", "â": "a", "ä": "a", "ã": "a", "å": "a",
  "ē": "e", "é": "e", "è": "e", "ê": "e", "ë": "e", "ī": "i", "í": "i", "ì": "i", "î": "i", "ï": "i",
  "ō": "o", "ó": "o", "ò": "o", "ô": "o", "ö": "o", "õ": "o", "ū": "u", "ú": "u", "ù": "u", "û": "u",
  "ü": "u", "ñ": "n", "ç": "c", "ý": "y", "ÿ": "y" };
function foldAccents(s) {
  return String(s).replace(/[āáàâäãåēéèêëīíìîïōóòôöõūúùûüñçýÿ]/g, function (ch) { return ACCENT_MAP[ch] || ch; });
}
function exactWords(value) {
  var seen = {}, out = [];
  foldAccents(String(value).toLowerCase()).replace(/[^a-z0-9]+/g, " ").split(" ").forEach(function (w) {
    if (!w || TITLE_NOISE[w] || /^\d+$/.test(w) || /^s\d{1,2}(e\d{1,2})?$/.test(w) || /^e\d{1,2}$/.test(w)) return;
    if (!seen[w]) { seen[w] = 1; out.push(w); }
  });
  return out;
}
function isExactTitle(queryTitle, candTitle) {
  var q = exactWords(queryTitle), c = exactWords(candTitle);
  if (!q.length || !c.length) return false;
  if (q.join("") === c.join("")) return true;
  var cset = {};
  c.forEach(function (w) { cset[w] = 1; });
  var contained = true;
  for (var i = 0; i < q.length; i++) if (!cset[q[i]]) { contained = false; break; }
  if (contained && (2 * q.length) / (q.length + c.length) >= 0.8) return true;
  var stripped = [];
  for (var j = 0; j < c.length; j++) { if (!isTailJunk(c[j])) stripped.push(c[j]); }
  if (stripped.length && stripped.join("") === q.join("") && c.slice(0, stripped.length).join("") === q.join("")) return true;
  return false;
}
// The site's post titles are formulaic: "Download Jawan – Netflix (2023) ...".
// The comparable title is the lead segment before the year bracket / dash.
function cleanSiteTitle(raw) {
  var t = String(raw || "").replace(/^download\s*/i, "");
  t = t.split("(")[0].split("|")[0].split(" – ")[0].split(" - ")[0];
  return t.replace(/\s+/g, " ").trim();
}
function yearOf(text) {
  var m = /\b(19|20)\d{2}\b/.exec(String(text || ""));
  return m ? parseInt(m[0], 10) : null;
}

// ---------- TMDB ----------
function tmdbMeta(tmdbId, mediaType) {
  var kind = mediaType === "tv" ? "tv" : "movie";
  return getJson("https://api.themoviedb.org/3/" + kind + "/" + tmdbId + "?api_key=" + TMDB_KEY, {}, 10000)
    .then(function (j) {
      if (!j || !(j.title || j.name)) return null;
      var d = j.release_date || j.first_air_date || "";
      return { title: j.title || j.name, year: d ? parseInt(d.slice(0, 4), 10) : null, imdbId: j.imdb_id || null };
    })
    .catch(function () { return null; });
}

// ---------- site search ----------
// 2026-10-28: the site rotates domains (new4 -> new5) faster than
// urls.json updates, and the old domain 302-redirects to the new one
// WITHOUT the query string, so search.php answers with the latest posts
// instead of matches. Two guards, both fail-open:
//  (a) if the fetch's final URL (r.url) sits on a different origin, the
//      domain has rotated: adopt it and re-run the search there once;
//  (b) searchSite only accepts Typesense hits that actually relate to
//      the query, so a query-stripped "latest posts" page never counts
//      as a successful search and never blocks the WP fallback.
function searchTypesense(base, query, retried) {
  var url = base + "/search.php?q=" + encodeURIComponent(query) + "&per_page=10";
  return fetchWithTimeout(url, { headers: { Referer: base + "/" } }, 9000)
    .then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      var finalOrigin = null;
      try {
        var om = /^(https?:\/\/[^\/]+)/i.exec(r.url || "");
        if (om) finalOrigin = om[1];
      } catch (e) {}
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (e) { j = null; }
        var hits = (j && j.hits) || [], out = [];
        hits.forEach(function (h) {
          var doc = h.document || {};
          if (!doc.permalink || !doc.post_title) return;
          out.push({ title: decodeHtml(doc.post_title), href: doc.permalink, year: yearOf(doc.post_title), content: null });
        });
        if (!retried && finalOrigin && finalOrigin !== base.replace(/\/+$/, "")) {
          MAIN_URL = finalOrigin;
          DISCOVERED_BASE = finalOrigin;
          return searchTypesense(finalOrigin, query, true);
        }
        return out;
      });
    })
    .catch(function () { return []; });
}
function hitsRelateToQuery(hits, query) {
  var words = foldAccents(String(query || "").toLowerCase()).replace(/[^a-z0-9]+/g, " ").split(" ");
  var sig = [];
  words.forEach(function (w) { if (w.length >= 3 && !TITLE_NOISE[w]) sig.push(w); });
  if (!sig.length) return true;
  for (var i = 0; i < hits.length; i++) {
    var t = foldAccents(String(hits[i].title || "").toLowerCase());
    for (var j = 0; j < sig.length; j++) if (t.indexOf(sig[j]) !== -1) return true;
  }
  return false;
}
function searchWp(base, query) {
  return getJson(base + "/wp-json/wp/v2/posts?search=" + encodeURIComponent(query) +
    "&per_page=15&_fields=title,link,content", { Accept: "application/json" }, 10000)
    .then(function (json) {
      if (!json || !json.length) return [];
      return json.map(function (post) {
        var title = decodeHtml(String(post.title.rendered || "").replace(/<[^>]+>/g, ""));
        return { title: title, href: post.link, year: yearOf(title),
          content: post.content && post.content.rendered ? post.content.rendered : null };
      });
    })
    .catch(function () { return []; });
}
function searchSite(query) {
  var bases = [MAIN_URL];
  FALLBACK_DOMAINS.forEach(function (b) { if (bases.indexOf(b) === -1 && bases.length < 3) bases.push(b); });
  var chain = Promise.resolve([]);
  bases.forEach(function (base) {
    chain = chain.then(function (found) {
      if (found.length) return found;
      return searchTypesense(base, query).then(function (r) {
        var discovered = DISCOVERED_BASE; DISCOVERED_BASE = null;
        if (r.length && hitsRelateToQuery(r, query)) MAIN_URL = discovered || base;
        return (r.length && hitsRelateToQuery(r, query)) ? r : [];
      });
    });
  });
  return chain.then(function (r) {
    return r.length ? r : searchWp(MAIN_URL, query);
  });
}
function pickPost(hits, meta, isSeries, seasonNum) {
  var best = null;
  hits.forEach(function (h) {
    var base = cleanSiteTitle(h.title);
    if (!isExactTitle(meta.title, base)) return;
    if (meta.year && h.year && Math.abs(h.year - meta.year) > 1) return;
    if (isSeries && seasonNum != null && !new RegExp("season\\s*0*" + seasonNum + "\\b", "i").test(h.title)
        && !/season\s*\d+\s*[-–]\s*\d+/i.test(h.title) && !/complete/i.test(h.title)) {
      // series post that names other seasons only: still usable if it's a
      // complete-pack post; otherwise prefer ones naming our season
      if (best) return;
    }
    if (!best) best = h;
  });
  return best;
}

// ---------- hubcloud search-recover ----------
function extractRecoverInfo(html) {
  var fromAcs = [], seen = {}, m;
  var re = /hubcloud\.[a-z]+\/drive\/search-recover\.php\?[^"'\s]*/gi;
  while ((m = re.exec(html)) !== null) {
    var url = m[0].replace(/&amp;/g, "&");
    var fm = /from_ac=([^&]+)/.exec(url);
    // Self-healing: the post page itself links the live HubCloud host —
    // keep it with the token so the search uses the host the site uses.
    if (fm && !seen[fm[1]]) { seen[fm[1]] = 1; fromAcs.push({ fromAc: fm[1], host: "https://" + url.split("/")[0] }); }
    if (fromAcs.length >= 2) break;
  }
  return fromAcs;
}
function recoverSearch(fromAc, query, host) {
  var primary = host || HUBCLOUD_BASE || HUBCLOUD_FALLBACK;
  var url = primary + "/drive/search-recover.php?api=search&q=" + encodeURIComponent(query) +
    "&page=1&from_ac=" + encodeURIComponent(fromAc) + "&_mdcb=" + Date.now();
  return getJson(url, { Accept: "application/json", Referer: primary + "/" }, 12000)
    .then(function (j) { return (j && j.hits) || []; })
    .catch(function () {
      if (primary === HUBCLOUD_FALLBACK) return [];
      var url2 = HUBCLOUD_FALLBACK + "/drive/search-recover.php?api=search&q=" + encodeURIComponent(query) +
        "&page=1&from_ac=" + encodeURIComponent(fromAc) + "&_mdcb=" + Date.now();
      return getJson(url2, { Accept: "application/json", Referer: HUBCLOUD_FALLBACK + "/" }, 12000)
        .then(function (j) { return (j && j.hits) || []; })
        .catch(function () { return []; });
    });
}
function fileNameMatches(fileName, meta, isSeries, seasonNum, episodeNum) {
  var fn = String(fileName || "");
  if (/\.(zip|rar|7z|tar|gz|nfo|srt|ass|sub)$/i.test(fn)) return false;
  var words = exactWords(meta.title);
  var fnWords = {};
  foldAccents(fn.toLowerCase()).replace(/[^a-z0-9]+/g, " ").split(" ").forEach(function (w) { fnWords[w] = 1; });
  for (var i = 0; i < words.length; i++) if (!fnWords[words[i]]) return false;
  // 2026-10-28: hubcloud's fuzzy recover search returns sequel files for
  // originals ("The Matrix 1999" -> Resurrections/Reloaded/Revolutions,
  // all containing the word "matrix"). For movies, a filename carrying a
  // year that is not the TMDB year is a different movie, not a match.
  // Fail open when the filename carries no year at all. Series keep the
  // SxxExx/episode check below, which already pins the episode.
  if (!isSeries && meta.year) {
    var ym = fn.match(/\b(19|20)\d{2}\b/g), yearOk = false, hasAnyYear = false;
    if (ym) {
      hasAnyYear = true;
      for (var k = 0; k < ym.length; k++) if (parseInt(ym[k], 10) === meta.year) { yearOk = true; break; }
    }
    if (hasAnyYear && !yearOk) return false;
  }
  // 2026-10-28 (2): yearless sequel files evade the year guard above
  // ("Matrix.2.The.Matrix.Reloaded.1080p..." carries no year at all, yet
  // pixeldrain proves it is Reloaded, not The Matrix). Reject a movie file
  // whose words include a franchise-sequel word the query title does not
  // contain. Query-aware: a sequel title itself (e.g. "John Wick:
  // Chapter 4") still matches its own files, since the word is then in
  // the query.
  if (!isSeries) {
    var SEQ = ["reloaded", "revolutions", "resurrections", "chapter"];
    for (var s = 0; s < SEQ.length; s++) {
      if (!fnWords[SEQ[s]]) continue;
      var inQuery = false;
      for (var w2 = 0; w2 < words.length; w2++) if (words[w2] === SEQ[s]) { inQuery = true; break; }
      if (!inQuery) return false;
    }
  }
  if (isSeries && seasonNum != null && episodeNum != null) {
    var se = /\bS0*(\d{1,3})E0*(\d{1,3})\b/i.exec(fn);
    if (se) return parseInt(se[1], 10) === seasonNum && parseInt(se[2], 10) === episodeNum;
    var em = /episode\s*0*(\d{1,3})\b/i.exec(fn);
    if (em) return parseInt(em[1], 10) === episodeNum;
    return false; // series hits must identify the episode
  }
  return true;
}
function parseQuality(text) {
  var s = String(text || "");
  var m = /(2160|1440|1080|720|480)\s*P/i.exec(s);
  if (m) return m[1] + "p";
  if (/4K|UHD/i.test(s)) return "2160p";
  return "HD";
}

// ---------- mdrive.lol archive path (older posts) ----------
function extractArchiveLinks(html, season) {
  // Download sections are <h5> headings ("DOWNLOAD – SEASON 5 Complete"),
  // often in reverse season order; assign each archive link the season of
  // the last section heading before it.
  var marks = [], m;
  var headingRe = /<h[2-6][^>]*>[\s\S]{0,140}?Season\s*0*(\d+)\b/gi;
  while ((m = headingRe.exec(html)) !== null) marks.push({ index: m.index, season: parseInt(m[1], 10) });
  var links = [];
  var re = /href="(https?:\/\/mdrive\.lol\/archive\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = re.exec(html)) !== null) {
    if (season != null) {
      var assigned = null;
      for (var i = 0; i < marks.length; i++) {
        if (marks[i].index <= m.index) assigned = marks[i].season;
        else break;
      }
      if (assigned !== season) continue;
    }
    var label = m[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (/zip/i.test(label)) continue;
    var sm = /\[([\d.]+\s*(?:MB|GB|TB))\]/i.exec(label);
    links.push({ url: m[1], quality: parseQuality(label), size: sm ? "[" + sm[1] + "]" : "" });
  }
  return links;
}
function extractHostLinks(archiveUrl, episode) {
  return getText(archiveUrl, { Referer: MAIN_URL + "/" }, 12000)
    .then(function (html) {
      if (!html) return [];
      var links = [], m;
      var re = /https?:\/\/hubcloud\.[a-z0-9.-]+\/drive\/[a-z0-9_-]+/gi;
      while ((m = re.exec(html)) !== null) {
        if (episode != null) {
          var preceding = html.substring(Math.max(0, m.index - 300), m.index);
          var epRe = /\b(?:EP|Episode)\s*0*(\d+)\b/gi, em, lastEp = -1;
          while ((em = epRe.exec(preceding)) !== null) lastEp = parseInt(em[1], 10);
          if (lastEp !== episode) continue;
        }
        links.push(m[0]);
      }
      return links;
    })
    .catch(function () { return []; });
}

// ---------- hubcloud drive resolution ----------
function collectFromPage(html) {
  var page = decodeHtml(html);
  var out = [], m;
  var pdRe = /pixeldrain\.(?:dev|com)\/u\/([A-Za-z0-9_-]+)/g;
  var pd = {};
  while ((m = pdRe.exec(page)) !== null) pd[m[1]] = 1;
  Object.keys(pd).forEach(function (id) {
    out.push({ url: "https://pixeldrain.dev/api/file/" + id + "?download", type: "PixelDrain" });
  });
  var wRe = /href="(https?:\/\/[a-z0-9.-]+\.workers\.dev\/[^"]+)"/gi;
  while ((m = wRe.exec(page)) !== null) {
    if (/\.zip(?:["?]|$)/i.test(m[1])) continue;
    if (/\.(mkv|mp4|avi|webm)/i.test(m[1])) out.push({ url: m[1], type: "Workers" });
  }
  var r2Re = /href="(https?:\/\/[a-z0-9.-]*(?:\.r2\.dev|\.r2\.cloudflarestorage\.com)\/[^"]+)"/gi;
  while ((m = r2Re.exec(page)) !== null) out.push({ url: m[1], type: "R2" });
  var fslRe = /href="(https?:\/\/fsl\.gigabytes\.icu[^"]+)"/gi;
  while ((m = fslRe.exec(page)) !== null) out.push({ url: m[1], type: "FSL" });
  var vidRe = /href="(https?:\/\/[^\"]+\.(?:mkv|mp4|avi|webm)\?token=\d+[^\"]*)"/gi;
  while ((m = vidRe.exec(page)) !== null) out.push({ url: m[1], type: "Direct" });
  return out.filter(function (f) {
    return !/drive\.google\.com|docs\.google\.com/.test(f.url);
  });
}
// 2026-10-28: pixeldrain files get deleted (negn6f = 404 not_found) while
// hub pages keep listing them; shipping them yields dead rows. Probe each
// PixelDrain id via /api/file/<id>/info and drop only ids the API
// positively reports as gone (HTTP 404 or success:false). Fail open: any
// other check error keeps the link, so a transient failure never deletes
// a good row. Non-PixelDrain links are never probed.
function checkPixeldrainAlive(link) {
  var m = /api\/file\/([A-Za-z0-9_-]+)/.exec(link.url);
  var id = m ? m[1] : null;
  if (!id) return Promise.resolve(link);
  return getText("https://pixeldrain.dev/api/file/" + id + "/info", {}, 8000).then(function (t) {
    try {
      var j = JSON.parse(t);
      if (j && j.success === false) return null;
      // The info API returns the real file name — the exact release.
      // Keep it so subtitle matching can use the true release, not just
      // the post title (which lists several qualities at once).
      if (j && j.name) link.name = String(j.name);
    } catch (e) {}
    return link;
  }).catch(function (e) {
    if (/HTTP 404/.test(String(e && e.message))) return null;
    return link;
  });
}
function resolveHubcloud(hubUrl) {
  return getText(hubUrl, { Cookie: "xla=s4t", Referer: MAIN_URL + "/" }, 12000)
    .then(function (page1) {
      if (!page1) return [];
      var nextUrl = null;
      var vm = /var\s+url\s*=\s*['"]([^'"]+)['"]/.exec(page1);
      if (vm) nextUrl = vm[1];
      else {
        var am = /<a\s+id="download"\s+(?:x-href|href)="([^"]+)"/.exec(page1);
        if (am) nextUrl = am[1];
      }
      if (!nextUrl || nextUrl.indexOf("http") !== 0) return [];
      return getText(nextUrl, { Cookie: "xla=s4t", Referer: hubUrl }, 12000)
        .then(function (page2) {
          if (!page2) return [];
          var found = collectFromPage(page2);
          var pd = found.filter(function (f) { return f.type === "PixelDrain"; });
          var rest = found.filter(function (f) { return f.type !== "PixelDrain"; });
          if (!pd.length) return found;
          return Promise.all(pd.map(checkPixeldrainAlive)).then(function (checked) {
            var live = checked.filter(function (x) { return !!x; });
            return live.length ? live : rest;
          });
        });
    })
    .catch(function () { return []; });
}

// ---------- main ----------
// __STREAM_LABEL_FORMATTER__ v2: one-line emoji label for every stream.
// Movie:  🎬 <Title> • 📺 <Quality> • 🔊 <Audio> • 💬 <Subs> • 🖥️ <Provider> • 🗄️ <Server>
// Series: 🎬 <Title> • 📺 <Quality> • 📂 Season <N> • 🎞️ Episode <N> • 🔊 <Audio> • 💬 <Subs> • 🖥️ <Provider> • 🗄️ <Server>
// Segments with no data are omitted, except Quality (always shown, "Unknown" fallback).
// Server = explicit server label when the provider knows one, else the stream URL's hostname.
// Pure string work, no timers, no TextEncoder, no fetch. Never throws.
function formatStreamLabel(o) {
  try {
    o = o || {};
    var parts = [];
    function str(v) { return (v === undefined || v === null) ? "" : String(v).trim(); }
    function langName(v) {
      var k = str(v).toLowerCase();
      var map = { en: "English", eng: "English", english: "English", hi: "Hindi", hin: "Hindi", hindi: "Hindi",
        es: "Spanish", spa: "Spanish", fr: "French", fre: "French", fra: "French", de: "German", ger: "German", deu: "German",
        it: "Italian", ita: "Italian", pt: "Portuguese", por: "Portuguese", ru: "Russian", rus: "Russian",
        ar: "Arabic", ara: "Arabic", bn: "Bengali", ben: "Bengali", zh: "Chinese", chi: "Chinese", zho: "Chinese",
        ja: "Japanese", jpn: "Japanese", ko: "Korean", kor: "Korean", ta: "Tamil", tam: "Tamil", te: "Telugu", tel: "Telugu",
        ml: "Malayalam", mal: "Malayalam", mr: "Marathi", mar: "Marathi", pa: "Punjabi", pan: "Punjabi",
        ur: "Urdu", urd: "Urdu", id: "Indonesian", ind: "Indonesian", ms: "Malay", msa: "Malay", vi: "Vietnamese",
        vie: "Vietnamese", th: "Thai", tha: "Thai", tl: "Filipino", fil: "Filipino", nl: "Dutch", nld: "Dutch",
        sv: "Swedish", swe: "Swedish", da: "Danish", dan: "Danish", fi: "Finnish", fin: "Finnish",
        no: "Norwegian", nor: "Norwegian", pl: "Polish", pol: "Polish", tr: "Turkish", tur: "Turkish",
        uk: "Ukrainian", ukr: "Ukrainian", cs: "Czech", ces: "Czech", cze: "Czech", el: "Greek", ell: "Greek",
        he: "Hebrew", heb: "Hebrew", ro: "Romanian", ron: "Romanian", rum: "Romanian", hu: "Hungarian", hun: "Hungarian", arabic: "Arabic", bengali: "Bengali", chinese: "Chinese", filipino: "Filipino", indonesian: "Indonesian", portuguese: "Portuguese", russian: "Russian", urdu: "Urdu", spanish: "Spanish", french: "French", german: "German", italian: "Italian", japanese: "Japanese", korean: "Korean", tamil: "Tamil", telugu: "Telugu", malayalam: "Malayalam", marathi: "Marathi", punjabi: "Punjabi", vietnamese: "Vietnamese", thai: "Thai", dutch: "Dutch", swedish: "Swedish", danish: "Danish", finnish: "Finnish", norwegian: "Norwegian", polish: "Polish", turkish: "Turkish", ukrainian: "Ukrainian", czech: "Czech", greek: "Greek", hebrew: "Hebrew", romanian: "Romanian", malay: "Malay" };
      if (map[k]) return map[k];
      return str(v);
    }
    var title = str(o.title);
    if (title) parts.push("🎬 " + title);
    var q = str(o.quality);
    if (!q || q.toLowerCase() === "unknown") q = "Unknown";
    parts.push("📺 " + q);
    if (o.season !== undefined && o.season !== null && String(o.season) !== "") parts.push("📂 Season " + o.season);
    if (o.episode !== undefined && o.episode !== null && String(o.episode) !== "") parts.push("🎞️ Episode " + o.episode);
    var audio = o.audio;
    if (Array.isArray(audio)) audio = audio.filter(function (a) { return str(a); }).join(" / ");
    audio = str(audio);
    if (audio && audio.toLowerCase() !== "unknown") parts.push("🔊 " + audio);
    var subs = o.subtitles;
    var langs = [];
    if (Array.isArray(subs)) {
      for (var i = 0; i < subs.length; i++) {
        var lg = (subs[i] && typeof subs[i] === "object") ? (subs[i].language || subs[i].name) : subs[i];
        lg = langName(lg);
        if (lg && langs.indexOf(lg) === -1) langs.push(lg);
      }
    } else if (typeof subs === "string" && str(subs)) { langs = [langName(subs)]; }
    if (langs.length) {
      var shown = langs.slice(0, 3).join(", ");
      if (langs.length > 3) shown += " +" + (langs.length - 3) + " more";
      parts.push("💬 " + shown);
    }
    var size = str(o.size);
    if (size) parts.push("📦 " + size);
    var extra = str(o.extra);
    if (extra) parts.push(extra);
    var src = str(o.source) || str(o.provider);
    if (src) parts.push("🖥️ " + src);
    var server = str(o.server);
    if (!server && str(o.url)) {
      var h = str(o.url).split("/")[2] || "";
      server = h.replace(/^www\./, "");
    }
    if (server) parts.push("🗄️ " + server);
    return parts.join(" • ");
  } catch (e) {
    try { return (o && (o.source || o.provider) ? String(o.source || o.provider) : "Stream") + " • " + (o && o.quality ? String(o.quality) : "Unknown"); } catch (e2) { return "Stream"; }
  }
}

// __STREAM_LABEL_FORMATTER__ v4 (size): user-spec body — heading is the provider name (in `name`), body is the essential info.
// Body lines: 🎬 Title [(Year)] | 📂 Season N • 🎞️ Episode N (series only) | 💎 Quality | ⏱️ Runtime | 🔊 Audio | 💾 File size | 🗄️ Server | 💬 Subtitles.
// Only lines with data are shown. Pure string work, no timers, no TextEncoder, no fetch. Never throws.
function formatStreamSize(o) {
  try {
    o = o || {};
    function str(v) { return (v === undefined || v === null) ? "" : String(v).trim(); }
    function langName(v) {
      var k = str(v).toLowerCase();
      var map = { en: "English", eng: "English", english: "English", hi: "Hindi", hin: "Hindi", hindi: "Hindi",
        es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", ru: "Russian",
        ar: "Arabic", bn: "Bengali", zh: "Chinese", ja: "Japanese", ko: "Korean", ta: "Tamil", te: "Telugu",
        ml: "Malayalam", mr: "Marathi", pa: "Punjabi", ur: "Urdu", id: "Indonesian", ms: "Malay",
        vi: "Vietnamese", th: "Thai", tl: "Filipino", nl: "Dutch", sv: "Swedish", da: "Danish",
        fi: "Finnish", no: "Norwegian", pl: "Polish", tr: "Turkish", uk: "Ukrainian", cs: "Czech",
        el: "Greek", he: "Hebrew", ro: "Romanian", hu: "Hungarian" };
      if (map[k]) return map[k];
      return str(v);
    }
    var lines = [];
    var title = str(o.title);
    if (title) {
      var t = "🎬 " + title;
      var year = str(o.year);
      if (year) t += " (" + year + ")";
      lines.push(t);
    }
    if (o.season !== undefined && o.season !== null && String(o.season) !== "" &&
        o.episode !== undefined && o.episode !== null && String(o.episode) !== "")
      lines.push("📂 Season " + o.season + " • 🎞️ Episode " + o.episode);
    var q = str(o.quality);
    if (q && q.toLowerCase() !== "unknown") lines.push("💎 " + q);
    var rt = o.runtime;
    var rtMin = 0;
    if (typeof rt === "number" && rt > 0) rtMin = Math.round(rt);
    else if (typeof rt === "string" && /^\d+$/.test(rt.trim())) rtMin = parseInt(rt.trim(), 10);
    if (rtMin > 0) {
      var rh = Math.floor(rtMin / 60), rm = rtMin % 60;
      lines.push("⏱️ " + (rh > 0 ? rh + "h " + (rm < 10 ? "0" : "") + rm + "m" : rm + "m"));
    }
    var audio = o.audio;
    if (Array.isArray(audio)) audio = audio.filter(function (a) { return str(a); }).join(" / ");
    audio = str(audio);
    if (audio && audio.toLowerCase() !== "unknown") lines.push("🔊 " + audio);
    var size = str(o.size);
    if (size) lines.push("💾 " + size);
    var server = str(o.server);
    if (!server && str(o.url)) {
      var h = str(o.url).split("/")[2] || "";
      server = h.replace(/^www\./, "");
    }
    if (server) lines.push("🗄️ " + server);
    var subs = o.subtitles;
    var langs = [];
    if (Array.isArray(subs)) {
      for (var i = 0; i < subs.length; i++) {
        var lg = (subs[i] && typeof subs[i] === "object") ? (subs[i].language || subs[i].name) : subs[i];
        lg = langName(lg);
        if (lg && langs.indexOf(lg) === -1) langs.push(lg);
      }
    } else if (typeof subs === "string" && str(subs)) { langs = [langName(subs)]; }
    if (langs.length) {
      var shown = langs.slice(0, 3).join(", ");
      if (langs.length > 3) shown += " +" + (langs.length - 3) + " more";
      lines.push("💬 " + shown);
    }
    return lines.join("\n");
  } catch (e) { return ""; }
}


// Secret gist holding the user's tokens (same file the showbox/gramcinema
// tokens live in). SCRAPER_SETTINGS always wins; the gist is only read when
// a key is missing from settings. The keys are never in the repo.
var TOKEN_FILE_URL = 'https://gist.githubusercontent.com/rareanimeaddon-blip/6fc363ac74cb8921d61c07a2c6bb59d6/raw/gistfile1.txt';
var _fileTokens = null;
var _fileTokensPromise = null;
function loadTokenFile() {
  if (_fileTokens) return Promise.resolve(_fileTokens);
  if (_fileTokensPromise) return _fileTokensPromise;
  if (!TOKEN_FILE_URL) { _fileTokens = {}; return Promise.resolve(_fileTokens); }
  try {
    _fileTokensPromise = fetch(TOKEN_FILE_URL).then(function (r) { return r && r.ok ? r.json() : null; }).then(function (j) { _fileTokens = j || {}; return _fileTokens; }).catch(function () { _fileTokens = {}; return _fileTokens; });
  } catch (e) { _fileTokens = {}; return Promise.resolve(_fileTokens); }
  return _fileTokensPromise;
}
function _setting(cfg, key) {
  try {
    if (cfg && cfg[key]) return String(cfg[key]).trim();
  } catch (e) {}
  return '';
}
function getSubdlKeys(cfg) {
  var k1 = _setting(cfg, 'subdlApiKey');
  var k2 = _setting(cfg, 'subdlApiKey2');
  if (k1 && k2) return Promise.resolve([k1, k2]);
  return loadTokenFile().then(function (t) {
    if (!k1) { try { if (t && t.subdlApiKey) k1 = String(t.subdlApiKey).trim(); } catch (e) {} }
    if (!k2) { try { if (t && t.subdlApiKey2) k2 = String(t.subdlApiKey2).trim(); } catch (e) {} }
    var out = [];
    if (k1) out.push(k1);
    if (k2 && k2 !== k1) out.push(k2);
    return out;
  }).catch(function () {
    var out = [];
    if (k1) out.push(k1);
    if (k2 && k2 !== k1) out.push(k2);
    return out;
  });
}
function getWyzieKeys(cfg) {
  var k1 = _setting(cfg, 'wyzieApiKey');
  var k2 = _setting(cfg, 'wyzieApiKey2');
  if (k1 && k2) return Promise.resolve([k1, k2]);
  return loadTokenFile().then(function (t) {
    if (!k1) { try { if (t && t.wyzieApiKey) k1 = String(t.wyzieApiKey).trim(); } catch (e) {} }
    if (!k2) { try { if (t && t.wyzieApiKey2) k2 = String(t.wyzieApiKey2).trim(); } catch (e) {} }
    var out = [];
    if (k1) out.push(k1);
    if (k2 && k2 !== k1) out.push(k2);
    return out;
  }).catch(function () {
    var out = [];
    if (k1) out.push(k1);
    if (k2 && k2 !== k1) out.push(k2);
    return out;
  });
}
// ---- Subtitle addon (Infinite Streams Subtitles, Cloudflare Worker) ----
// The provider asks the addon for this title's subtitles instead of
// calling SubDL/Wyzie/mirror directly. The addon returns its ranked list
// (Sunsync pre-synced first, then SubDL, Wyzie, mirror); the provider
// picks the best match per row with the existing token scorer, so each
// stream carries the subtitle that fits its own release. The addon needs
// the user's keys in the URL config to return SubDL/Wyzie results —
// without them it returns Sunsync + mirror only. Pure-JS base64url
// (no Buffer/btoa in the TV guest); keys are ASCII so one char = one byte.
var ADDON_BASE = 'https://infinite-subtitles.teghvirsingh-work.workers.dev';
function b64urlEncodeAscii(str) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var out = '';
  for (var i = 0; i < str.length; i += 3) {
    var c1 = str.charCodeAt(i) & 255;
    var c2 = (i + 1 < str.length) ? str.charCodeAt(i + 1) & 255 : NaN;
    var c3 = (i + 2 < str.length) ? str.charCodeAt(i + 2) & 255 : NaN;
    var n = (c1 << 16) | ((isNaN(c2) ? 0 : c2) << 8) | (isNaN(c3) ? 0 : c3);
    out += chars[(n >>> 18) & 63] + chars[(n >>> 12) & 63] + (isNaN(c2) ? '=' : chars[(n >>> 6) & 63]) + (isNaN(c3) ? '=' : chars[n & 63]);
  }
  return out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function addonConfigStr(sdKeys, wzKeys) {
  var o = {};
  if (sdKeys && sdKeys[0]) o.s = sdKeys[0];
  if (sdKeys && sdKeys[1] && sdKeys[1] !== sdKeys[0]) o.s2 = sdKeys[1];
  if (wzKeys && wzKeys[0]) o.w = wzKeys[0];
  if (wzKeys && wzKeys[1] && wzKeys[1] !== wzKeys[0]) o.w2 = wzKeys[1];
  var has = o.s || o.s2 || o.w || o.w2;
  if (!has) return '';
  return b64urlEncodeAscii(JSON.stringify(o));
}
// One addon call per title; returns the addon's ranked English subtitles
// as {id, url, release} for the per-row matcher. [] on any failure.
function addonSubs(imdbId, isSeries, season, episode, cfg) {
  return Promise.all([getSubdlKeys(cfg), getWyzieKeys(cfg)]).then(function (ks) {
    var cfgStr = addonConfigStr(ks[0], ks[1]);
    var path = isSeries
      ? '/subtitles/series/' + imdbId + ':' + season + ':' + episode + '.json'
      : '/subtitles/movie/' + imdbId + '.json';
    var url = ADDON_BASE + (cfgStr ? '/' + cfgStr : '') + path;
    return fetch(url).then(function (r) {
      if (!r.ok) return [];
      return r.json();
    }).then(function (j) {
      var list = (j && j.subtitles) || [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i] || {};
        var lang = String(it.lang || '').toLowerCase();
        if (lang !== 'en' && lang !== 'eng') continue;
        var u2 = it.url || '';
        if (u2.indexOf('https://') !== 0) continue;
        var rel = it.movieReleaseName || it.subtitleFileName || '';
        if (!rel) continue;
        out.push({ id: it.id, url: u2, release: rel });
      }
      return out;
    }).catch(function () { return []; });
  }).catch(function () { return []; });
}
function osTokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(function (t) { return t.length > 0; });
}
function osGroup(name) {
  var s = String(name || '');
  // Last parenthesised chunk that is NOT just a year (e.g. "(2026)") — the
  // year is not a release group, and treating it as one makes every
  // same-year release "match" (+4). Skip pure years / pure numbers.
  var groups = s.match(/\(([^)]+)\)/g) || [];
  for (var gi = groups.length - 1; gi >= 0; gi--) {
    var g = groups[gi].replace(/[()]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s*4khdhub\s*$/, '').trim();
    if (!g) continue;
    if (/^\d{4}$/.test(g) || /^\d+$/.test(g)) continue;
    return g;
  }
  var m = s.match(/[-.]([A-Za-z][A-Za-z0-9]{1,})\s*$/);
  if (m) return m[1].toLowerCase();
  return '';
}
function osReleaseFeatures(name) {
  var toks = osTokens(name);
  var set = {};
  for (var i = 0; i < toks.length; i++) set[toks[i]] = true;
  var squashed = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  var source = '';
  if (squashed.indexOf('bluray') !== -1) source = 'bluray';
  else if (squashed.indexOf('webdl') !== -1) source = 'webdl';
  else if (squashed.indexOf('webrip') !== -1) source = 'webrip';
  else if (squashed.indexOf('hdtv') !== -1) source = 'hdtv';
  else if (squashed.indexOf('dvdrip') !== -1) source = 'dvdrip';
  else if (set['ts'] || set['telesync']) source = 'ts';
  return {
    group: osGroup(name),
    source: source,
    res: set['2160p'] ? '2160p' : set['1080p'] ? '1080p' : set['720p'] ? '720p' : set['480p'] ? '480p' : '',
    codec: (set['x265'] || set['hevc'] || squashed.indexOf('h265') !== -1) ? 'hevc' : (set['x264'] || set['avc'] || squashed.indexOf('h264') !== -1) ? 'avc' : '',
    imax: !!set['imax'],
    remux: !!set['remux']
  };
}
function osScore(fileF, subF) {
  var s = 0;
  if (fileF.group && subF.group && fileF.group === subF.group) s += 4;
  else if (fileF.group && subF.group) {
    var fg = fileF.group.split(' '), sg = subF.group.split(' ');
    for (var i = 0; i < fg.length; i++) { if (sg.indexOf(fg[i]) !== -1) { s += 2; break; } }
  }
  if (fileF.source && fileF.source === subF.source) s += 2;
  if (fileF.res && fileF.res === subF.res) s += 1;
  if (fileF.codec && fileF.codec === subF.codec) s += 1;
  if (fileF.imax && subF.imax) s += 1;
  if (fileF.remux && subF.remux) s += 1;
  return s;
}
function osBestMatch(releaseTitle, subs) {
  if (!releaseTitle || !subs || !subs.length) return null;
  var ff = osReleaseFeatures(releaseTitle);
  var best = null, bestScore = 0;
  for (var k = 0; k < subs.length; k++) {
    var sc = osScore(ff, osReleaseFeatures(subs[k].release));
    if (sc > bestScore) { bestScore = sc; best = subs[k]; }
  }
  return (best && bestScore >= 4) ? best : null;
}
// Best subtitle by release fit, with no threshold — returns {sub, score}.
// Used as the fallback when osBestMatch finds nothing: the highest-scoring
// subtitle for this row's release (same resolution class at least) is
// far better than the addon's top-ranked one, which is ranked by source
// quality, not by how well it fits this row. A BluRay-synced subtitle on
// a CAM row scores 0 here and is never picked.
function osBestAny(releaseTitle, subs) {
  if (!releaseTitle || !subs || !subs.length) return null;
  var ff = osReleaseFeatures(releaseTitle);
  var best = null, bestScore = 0;
  for (var k = 0; k < subs.length; k++) {
    var sf = osReleaseFeatures(subs[k].release);
    var sc = osScore(ff, sf);
    if (sc > bestScore) { bestScore = sc; best = subs[k]; }
  }
  if (!best) return null;
  return { sub: best, score: bestScore };
}
function osAttachSubtitles(rows, imdbId, isSeries, season, episode, cfg) {
  // Subtitles come ONLY from the Infinite Subtitles addon. One addon call
  // per title; the best subtitle for each row’s own release is attached
  // automatically. No direct SubDL/Wyzie/mirror calls from this provider.
  try {
    if (cfg && cfg.osSubtitles === false) return Promise.resolve(rows);
    if (!imdbId || !rows || !rows.length) return Promise.resolve(rows);
    var cleanup = function () {
      for (var c = 0; c < rows.length; c++) { try { delete rows[c]._rel; delete rows[c]._releaseTitle; } catch (e) {} }
      return rows;
    };
    var prep = function () {
      for (var i = 0; i < rows.length; i++) {
        var rel = rows[i]._releaseTitle || '';
        if (!rel && rows[i].url) {
          try { rel = decodeURIComponent(String(rows[i].url).split('/').pop() || '').replace(/.[^.]+$/, ''); } catch (e) {}
        }
        rows[i]._rel = rel;
      }
    };
    prep();
    return addonSubs(imdbId, isSeries, season, episode, cfg).then(function (adSubs) {
      for (var i = 0; i < rows.length; i++) {
        var hit = osBestMatch(rows[i]._rel, adSubs);
        if (!hit) {
          var any = osBestAny(rows[i]._rel, adSubs);
          if (any && any.score >= 1) hit = any.sub;
        }
        if (!hit && adSubs.length) {
          // No release fit at all (e.g. a 480p row when the addon only has
          // 1080p subtitles). The addon only returns subtitles for THIS
          // title, so the top-ranked non-Sunsync one is the right movie —
          // attach it, unless the row is a CAM/TS, where no proper-release
          // subtitle can match the recording's timing.
          var rl = (rows[i]._rel || '').toLowerCase();
          if (rl.indexOf('cam') === -1 && rl.indexOf('ts') === -1) {
            for (var k = 0; k < adSubs.length; k++) {
              var cand = adSubs[k];
              var cid = String(cand.id || '').toLowerCase();
              var crel = String(cand.release || '').toLowerCase();
              if (cid.indexOf('sunsync') === -1 && crel.indexOf('sunsync') === -1) { hit = cand; break; }
            }
          }
        }
        if (hit) rows[i].subtitles = [{ id: String(hit.id), url: hit.url, lang: 'en' }];
      }
      return cleanup();
    }).catch(function () { return cleanup(); });
  } catch (e) { return Promise.resolve(rows); }
}

// Quality rank (v1.1.15, 2026-12-11): rows sort highest first —
// 4K/2160p, 1080p, 720p, 480p, 360p. "HD" counts as 720p, "SD" as
// 480p, anything unrecognized ranks last (0). The sort is stable:
// equal qualities keep their original order.
function moviesdriveQualityRank(q) {
  var s = String(q || "").toLowerCase();
  if (/4k|2160|uhd/.test(s)) return 2160;
  var m = s.match(/(\d{3,4})/);
  if (m) return parseInt(m[1], 10);
  if (/hd/.test(s)) return 720;
  if (/sd/.test(s)) return 480;
  return 0;
}
function moviesdriveSortByQuality(rows) {
  return rows.map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
    var d = moviesdriveQualityRank(b.r.quality) - moviesdriveQualityRank(a.r.quality);
    return d !== 0 ? d : a.i - b.i;
  }).map(function (x) { return x.r; });
}

function getStreams(tmdbId, mediaType, seasonNum, episodeNum) {
  var isSeries = mediaType === "tv";
  if (isSeries && (seasonNum == null || episodeNum == null)) return Promise.resolve([]);
  return resolveDomain().then(function () {
    return tmdbMeta(tmdbId, mediaType);
  }).then(function (meta) {
    if (!meta) return [];
    return searchSite(meta.title).then(function (hits) {
      var post = pickPost(hits, meta, isSeries, seasonNum);
      if (!post) return [];
      var htmlP = post.content
        ? Promise.resolve(post.content)
        : getText(post.href.indexOf("http") === 0 ? post.href : MAIN_URL + post.href,
            { Referer: MAIN_URL + "/" }, 12000).catch(function () { return ""; });
      return htmlP.then(function (html) {
        if (!html) return [];
        // Two generations of posts: mdrive.lol archive buttons (older) and
        // hubcloud search-recover buttons (newer). Collect hub jobs from
        // whichever the post carries, then resolve them together.
        var jobs = [], seenJob = {};
        function addJob(hubUrl, quality, size) {
          if (!hubUrl || seenJob[hubUrl]) return;
          seenJob[hubUrl] = 1;
          jobs.push({ url: hubUrl, quality: quality || "HD", size: size || "" });
        }
        var archives = extractArchiveLinks(html, isSeries ? seasonNum : null);
        var archiveP = Promise.resolve();
        if (archives.length) {
          var picks = archives.slice(0, 3);
          archiveP = Promise.all(picks.map(function (a) {
            return extractHostLinks(a.url, isSeries ? episodeNum : null).then(function (hls) {
              hls.slice(0, 3).forEach(function (hu) { addJob(hu, a.quality, a.size); });
            });
          })).then(function () { return null; });
        }
        return archiveP.then(function () {
          if (jobs.length) return jobs;
          var fromAcs = extractRecoverInfo(html);
          if (!fromAcs.length) return jobs;
          var query = isSeries
            ? meta.title + " S" + (seasonNum < 10 ? "0" : "") + seasonNum + "E" + (episodeNum < 10 ? "0" : "") + episodeNum
            : meta.title + (meta.year ? " " + meta.year : "");
          return Promise.all(fromAcs.map(function (fa) { return recoverSearch(fa.fromAc, query, fa.host); }))
            .then(function (lists) {
              lists.forEach(function (l) {
                l.forEach(function (h) {
                  if (!fileNameMatches(h.file_name || "", meta, isSeries, seasonNum, episodeNum)) return;
                  addJob(h.url, parseQuality(h.file_name), h.size ? "[" + h.size + "]" : "");
                });
              });
              return jobs;
            });
        }).then(function (allJobs) {
          allJobs = allJobs.slice(0, 6);
          if (!allJobs.length) return [];
          var qRank = { "2160p": 5, "1440p": 4, "1080p": 3, "720p": 2, "480p": 1, "HD": 0 };
          allJobs.sort(function (a, b) { return (qRank[b.quality] || 0) - (qRank[a.quality] || 0); });
          var out = [], seen2 = {};
          var chain = Promise.resolve();
          allJobs.forEach(function (job, idx) {
            if (idx % 2 !== 0) return;
            var pair = allJobs.slice(idx, idx + 2);
            chain = chain.then(function () {
              if (out.length >= 4) return null;
              return Promise.all(pair.map(function (jj) {
                return resolveHubcloud(jj.url).then(function (urls) { return { job: jj, urls: urls }; });
              })).then(function (resolved) {
                resolved.forEach(function (r) {
                  r.urls.forEach(function (u) {
                    if (seen2[u.url]) return;
                    seen2[u.url] = 1;
                    var mdBody = formatStreamSize({ source: "MoviesDrive", title: meta.title, year: meta.year, quality: r.job.quality,
                      season: isSeries ? seasonNum : undefined, episode: isSeries ? episodeNum : undefined,
                      size: r.job.size || undefined, server: u.type || undefined, url: u.url });
                    out.push({
                      name: "MoviesDrive",
                      title: "MoviesDrive",
                      size: mdBody,
                      url: u.url,
                      quality: r.job.quality,
                      type: "direct",
                      _releaseTitle: (u && u.name) ? u.name : ((post && post.title) ? post.title : (meta.title + " " + (r.job.quality || ""))),
                    });
                  });
                });
              });
            });
          });
          return chain.then(function () {
            out.sort(function (a, b) { return (qRank[b.quality] || 0) - (qRank[a.quality] || 0); });
            out = moviesdriveSortByQuality(out);
            return osAttachSubtitles(out.slice(0, 8), meta.imdbId, isSeries, seasonNum, episodeNum, {
              osSubtitles: (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) ? SCRAPER_SETTINGS.osSubtitles : undefined,
              subdlApiKey: (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) ? SCRAPER_SETTINGS.subdlApiKey : undefined,
              subdlApiKey2: (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) ? SCRAPER_SETTINGS.subdlApiKey2 : undefined,
              year: meta.year || 0
            });
          });
        });
      });
    });
  }).catch(function () { return []; });
}

global.getStreams = getStreams;
if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
}

/* __CHAIN_RETRY_POSTLUDE__ v2: in a full TV search, providers die when
   the fetch service drops a hop or sits in a dead window. If a chain
   comes back empty, re-run it - the re-run is naturally spaced by the
   first attempt's own duration, which spans the short windows. Up to
   3 attempts, gated on total elapsed (<20s for #2, <38s for #3) so a
   slow provider never overruns the app budget. */
(function () {
  try {
    var g = (typeof globalThis !== "undefined") ? globalThis : null;
    var orig = null;
    if (typeof module !== "undefined" && module.exports && typeof module.exports.getStreams === "function") orig = module.exports.getStreams;
    else if (g && typeof g.getStreams === "function") orig = g.getStreams;
    if (!orig || orig.__chainRetry) return;
    var wrapped = function () {
      var args = arguments;
      var t0 = Date.now();
      var tries = 0;
      var run = function () {
        tries++;
        return Promise.resolve().then(function () { return orig.apply(null, args); }).then(function (res) {
          var el = Date.now() - t0;
          if (Array.isArray(res) && res.length === 0 && ((tries === 1 && el < 20000) || (tries === 2 && el < 38000))) return run();
          return res;
        }, function () {
          var el = Date.now() - t0;
          if ((tries === 1 && el < 20000) || (tries === 2 && el < 38000)) return run();
          return [];
        });
      };
      return run();
    };
    wrapped.__chainRetry = true;
    if (typeof module !== "undefined" && module.exports) module.exports.getStreams = wrapped;
    if (g) { try { g.getStreams = wrapped; } catch (e) {} }
  } catch (e) {}
})();
