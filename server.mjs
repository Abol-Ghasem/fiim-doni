import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import persianhiveIndex from './persianhive-index.js';

// IPv4-first avoids long fallback delays on networks where IPv6 AAAA lookups
// hang (common with fake-IP/vpn DNS on Windows).
dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = path.join(__dirname, 'template');
const PORT = Number(process.env.PORT || 3456);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sessionCache = {
  dornatvNonce: { value: null, expiresAt: 0 },
  donyayeNonce: { value: null, cookie: null, expiresAt: 0 },
  homeCache: { data: null, key: '', updatedAt: 0, expiresAt: 0 },
  network: { data: null, expiresAt: 0 },
};

let networkDetectionPromise = null;
let homeRefreshPromise = null;
let nextHomeRefreshAt = 0;

const POSTER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const POSTER_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const POSTER_FETCH_TIMEOUT_MS = 4000;
const POSTER_MAX_BYTES = 8 * 1024 * 1024;
const posterCache = new Map();
const posterInFlight = new Map();
let posterCacheBytes = 0;

// The server runs on the user's own machine, so its outbound IP equals the
// user's connection IP — enough to tell "inside Iran" from "VPN/tunnel".
// Network detection is single-flight so /api/home and /api/providers never
// duplicate the same external lookup on a cold start.
async function detectNetwork(force = false) {
  if (!force && sessionCache.network.data && Date.now() < sessionCache.network.expiresAt) {
    return sessionCache.network.data;
  }
  if (networkDetectionPromise) return networkDetectionPromise;

  const promise = detectNetworkFromServices();
  networkDetectionPromise = promise;
  try {
    return await promise;
  } finally {
    if (networkDetectionPromise === promise) networkDetectionPromise = null;
  }
}

async function detectNetworkFromServices() {
  const controllers = [];
  const request = async (url, parse) => {
    const controller = new AbortController();
    controllers.push(controller);
    const timeout = setTimeout(() => controller.abort(), 3500);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await parse(response);
    } finally {
      clearTimeout(timeout);
    }
  };

  const services = [
    () => request('https://ipwho.is/', async (response) => {
      const data = await response.json();
      if (!data.success || !data.country_code) throw new Error('bad response');
      return { ip: data.ip, country: data.country, countryCode: data.country_code };
    }),
    () => request('http://ip-api.com/json/?fields=status,country,countryCode,query', async (response) => {
      const data = await response.json();
      if (data.status !== 'success') throw new Error('bad response');
      return { ip: data.query, country: data.country, countryCode: data.countryCode };
    }),
    () => request('https://www.cloudflare.com/cdn-cgi/trace', async (response) => {
      const text = await response.text();
      const countryCode = text.match(/^loc=(.+)$/m)?.[1];
      const ip = text.match(/^ip=(.+)$/m)?.[1];
      if (!countryCode) throw new Error('bad response');
      return { ip, country: countryCode, countryCode };
    }),
  ];

  let result = null;
  try {
    // Race independent providers; the first healthy response wins instead of
    // waiting up to six seconds for each service in sequence.
    result = await Promise.any(services.map((service) => service()));
  } catch {}
  controllers.forEach((controller) => controller.abort());

  const data = result
    ? {
        ok: true,
        ip: result.ip || '',
        country: result.country || '',
        countryCode: result.countryCode || '',
        isIran: result.countryCode === 'IR',
        checkedAt: new Date().toISOString(),
      }
    : {
        ok: false,
        ip: '',
        country: '',
        countryCode: '',
        isIran: null,
        checkedAt: new Date().toISOString(),
      };

  // A short TTL makes VPN changes visible quickly without repeated lookups.
  sessionCache.network = { data, expiresAt: Date.now() + 60 * 1000 };
  return data;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function decodeHtml(str = '') {
  return String(str)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(str = '') {
  return decodeHtml(str.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

function absUrl(base, raw) {
  if (!raw) return '';
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

function getFilename(url = '') {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || url);
  } catch {
    return url;
  }
}

function guessQuality(url = '') {
  const m = url.match(/\b(2160|1080|720|576|480|360|240)p?\b/i) || url.match(/(2160|1080|720|480|360)/);
  const sub = /HardSub/i.test(url)
    ? 'زیرنویس چسبیده'
    : /SoftSub/i.test(url)
      ? 'سافت‌ساب'
      : /Dub(?:bed)?|Duble|RDUB/i.test(url)
        ? 'دوبله فارسی'
        : '';
  const codec = /(x265|hevc|10bit)/i.test(url) ? 'x265' : '';
  const q = m ? (m[1].endsWith('p') ? m[1] : `${m[1]}p`) : '';
  return [q, codec, sub].filter(Boolean).join(' • ') || (url.includes('.m3u8') ? 'HLS استریم' : 'لینک مستقیم');
}

function extractMediaLinks(html, filterRe = null) {
  const cleaned = html.replace(/\\\//g, '/');
  const raw = cleaned.match(/https?:\/\/[^"'\s<>\\]+\.(?:mp4|mkv|m3u8)(?:\?[^"'\s<>\\]*)?/gi) || [];
  const list = uniq(raw.map((u) => decodeHtml(u))).filter((u) => !filterRe || filterRe.test(u));
  return list.map((url) => ({
    url,
    label: guessQuality(url),
    filename: getFilename(url),
  }));
}

function extractMeta(html = '') {
  const desc =
    html.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]+content=(["'])(.*?)\1/i)?.[2] || '';
  const poster =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=(["'])(.*?)\1/i)?.[2] || '';
  const imdb = html.match(/imdb\.com\/title\/(tt\d+)/i)?.[1] || '';
  return {
    synopsis: stripTags(desc).slice(0, 320),
    poster: decodeHtml(poster),
    imdb,
  };
}

function groupLinksBySeason(links = []) {
  const seasonMap = new Map();
  const standalone = [];

  for (const l of links) {
    const target = `${decodeURIComponentSafe(l.url)} ${l.filename || ''} ${l.label || ''}`;
    const m =
      target.match(/S(\d{1,2})[._ -]?E(\d{1,3})(?!\d)/i) ||
      target.match(/\/s(\d{1,2})\/.*?[._ -]e(\d{1,3})(?!\d)/i) ||
      target.match(/\/g\/d\/[^/]+\/(\d{1,2})\/(\d{1,3})\//i);

    if (m) {
      const season = Number(m[1]);
      const episode = Number(m[2]);
      if (!seasonMap.has(season)) seasonMap.set(season, new Map());
      const epMap = seasonMap.get(season);
      if (!epMap.has(episode)) {
        epMap.set(episode, {
          season,
          episode,
          title: `قسمت ${episode}`,
          links: [],
        });
      }
      epMap.get(episode).links.push(l);
    } else {
      standalone.push(l);
    }
  }

  const seasons = [...seasonMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, epMap]) => ({
      season,
      label: `فصل ${season}`,
      episodes: [...epMap.values()].sort((a, b) => a.episode - b.episode),
    }));

  return { seasons, links: standalone };
}

function decodeURIComponentSafe(s = '') {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function buildLazySeasons(episodes = []) {
  if (!episodes.length) return [];
  const seasonMap = new Map();
  episodes.forEach((ep, idx) => {
    const season = Number(ep.season) || 1;
    const epNum = Number(ep.ep || ep.episode) || idx + 1;
    if (!seasonMap.has(season)) seasonMap.set(season, []);
    seasonMap.get(season).push({
      season,
      episode: epNum,
      title: ep.title || `قسمت ${epNum}`,
      url: ep.url,
      thumb: ep.thumb || '',
      lazy: true,
    });
  });

  return [...seasonMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, eps]) => ({
      season,
      label: `فصل ${season}`,
      episodes: eps.sort((a, b) => a.episode - b.episode),
    }));
}

function xmlEscape(s = '') {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function posterPlaceholderSvg(title = '') {
  const raw = String(title).trim();
  const initial = raw ? [...raw][0] : 'N';
  const safeInitial = xmlEscape(initial);
  const safeTitle = xmlEscape(raw.slice(0, 36));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#242424"/><stop offset="1" stop-color="#0d0d0d"/></linearGradient></defs>
<rect width="300" height="450" fill="url(#g)"/>
<rect x="0.5" y="0.5" width="299" height="449" fill="none" stroke="#333" stroke-width="1"/>
<text x="150" y="215" font-family="Segoe UI, Tahoma, sans-serif" font-size="104" font-weight="800" fill="rgba(255,255,255,0.13)" text-anchor="middle">${safeInitial}</text>
<text x="262" y="52" font-family="Arial Black, Arial, sans-serif" font-size="46" font-weight="900" fill="#e50914" text-anchor="middle">N</text>
<text x="150" y="412" font-family="Tahoma, sans-serif" font-size="16" fill="#9a9a9a" text-anchor="middle">${safeTitle}</text>
</svg>`;
}

function getCachedPoster(url) {
  const entry = posterCache.get(url);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    posterCache.delete(url);
    posterCacheBytes -= entry.buffer.length;
    return null;
  }
  // Map insertion order doubles as a small LRU list.
  posterCache.delete(url);
  posterCache.set(url, entry);
  return entry;
}

function cachePoster(url, entry) {
  if (!entry?.buffer?.length || entry.buffer.length > POSTER_CACHE_MAX_BYTES) return;
  const previous = posterCache.get(url);
  if (previous) {
    posterCache.delete(url);
    posterCacheBytes -= previous.buffer.length;
  }
  while (posterCacheBytes + entry.buffer.length > POSTER_CACHE_MAX_BYTES && posterCache.size) {
    const oldestKey = posterCache.keys().next().value;
    const oldest = posterCache.get(oldestKey);
    posterCache.delete(oldestKey);
    posterCacheBytes -= oldest.buffer.length;
  }
  posterCache.set(url, { ...entry, expiresAt: Date.now() + POSTER_CACHE_TTL_MS });
  posterCacheBytes += entry.buffer.length;
}

async function tryFetchPoster(url, referer, signal = AbortSignal.timeout(POSTER_FETCH_TIMEOUT_MS)) {
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: referer,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      redirect: 'follow',
      signal,
    });
    if (!response.ok) return null;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) return null;
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > POSTER_MAX_BYTES) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > POSTER_MAX_BYTES) return null;
    return { buffer, contentType };
  } catch {
    return null;
  }
}

async function loadPoster(url) {
  const cached = getCachedPoster(url);
  if (cached) return cached;
  if (posterInFlight.has(url)) return posterInFlight.get(url);

  const request = (async () => {
    let parsed;
    try {
      parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    } catch {
      return null;
    }

    const origin = `${parsed.origin}/`;
    // Race the origin against a resized WebP fallback. Whichever succeeds first
    // wins; a blocked/slow host no longer adds another full timeout in series.
    const source = `${parsed.host}${parsed.pathname}${parsed.search}`;
    const params = new URLSearchParams({ url: source, w: '420', h: '630', fit: 'cover', output: 'webp', q: '78' });
    const fallbackUrl = `https://images.weserv.nl/?${params}`;
    const controllers = [];
    const attempt = async (candidateUrl, referer) => {
      const controller = new AbortController();
      controllers.push(controller);
      const timeout = setTimeout(() => controller.abort(), POSTER_FETCH_TIMEOUT_MS);
      try {
        const result = await tryFetchPoster(candidateUrl, referer, controller.signal);
        if (!result) throw new Error('No image response');
        return result;
      } finally {
        clearTimeout(timeout);
      }
    };

    let result = null;
    try {
      result = await Promise.any([attempt(url, origin), attempt(fallbackUrl, '')]);
    } catch {}
    controllers.forEach((controller) => controller.abort());
    if (result) cachePoster(url, result);
    return result;
  })();

  posterInFlight.set(url, request);
  try {
    return await request;
  } finally {
    if (posterInFlight.get(url) === request) posterInFlight.delete(url);
  }
}

// Parallel upstream calls from one Node process saturate DNS/socket resources
// and make healthy sites look like they timed out, so provider searches are
// queued through a small fixed-size pool.
function createLimit(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

const searchLimit = createLimit(3);
const detailLimit = createLimit(3);

async function withTransientRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!/fetch failed|timeout|aborted/i.test(err?.message || '')) throw err;
    await new Promise((r) => setTimeout(r, 700));
    return fn();
  }
}

async function httpFetch(url, { method = 'GET', headers = {}, body = null, timeoutMs = 10000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'User-Agent': UA, ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, url: res.url, headers: res.headers, text };
}

function wpSearchAndEmbed(base) {
  return {
    async search(q, { perPage = 10 } = {}) {
      const endpoints = [
        { kind: 'movie', url: `${base}/wp-json/wp/v2/movie?${q ? `search=${encodeURIComponent(q)}&` : ''}per_page=${perPage}&_embed=wp:featuredmedia` },
        { kind: 'tv_show', url: `${base}/wp-json/wp/v2/tv_show?${q ? `search=${encodeURIComponent(q)}&` : ''}per_page=${perPage}&_embed=wp:featuredmedia` },
      ];
      const settled = await Promise.allSettled(
        endpoints.map(async (ep) => {
          const res = await httpFetch(ep.url, { headers: { Accept: 'application/json', Referer: `${base}/` } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = JSON.parse(res.text);
          return (Array.isArray(data) ? data : []).map((item) => {
            const media = item._embedded?.['wp:featuredmedia']?.[0];
            const poster =
              item.yoast_head_json?.og_image?.[0]?.url ||
              media?.source_url ||
              media?.media_details?.sizes?.medium?.source_url ||
              '';
            return {
              id: String(item.id),
              title: stripTags(item.title?.rendered || item.slug || ''),
              url: item.link,
              poster,
              posterFallback: media?.media_details?.sizes?.medium?.source_url || '',
              type: ep.kind === 'tv_show' ? 'سریال' : 'فیلم',
              mediaType: ep.kind === 'tv_show' ? 'series' : 'movie',
              synopsis: stripTags(item.excerpt?.rendered || item.yoast_head_json?.description || '').slice(0, 220),
            };
          });
        })
      );

      const items = [];
      for (const s of settled) {
        if (s.status === 'fulfilled') items.push(...s.value);
      }

      if (items.length > 0 || !q) return { items };

      const fallback = await httpFetch(`${base}/wp-json/wp/v2/search?search=${encodeURIComponent(q)}&per_page=15&_embed`, {
        headers: { Accept: 'application/json', Referer: `${base}/` },
      });
      if (!fallback.ok) throw new Error(`HTTP ${fallback.status}`);
      const list = JSON.parse(fallback.text);
      return {
        items: (Array.isArray(list) ? list : []).map((x) => {
          const self = x._embedded?.self?.[0];
          return {
            id: String(x.id),
            title: stripTags(x.title || ''),
            url: x.url,
            poster: self?.yoast_head_json?.og_image?.[0]?.url || '',
            type: x.subtype === 'tv_show' ? 'سریال' : x.subtype === 'episode' ? 'قسمت' : 'فیلم',
            mediaType: x.subtype === 'tv_show' ? 'series' : 'movie',
          };
        }),
      };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Accept: 'text/html', Referer: `${base}/` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const links = extractMediaLinks(html);
      const escBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const epRe = new RegExp(`<a[^>]+href=["'](${escBase}/episode/[a-z0-9-]+/?)["'][^>]*>([\\s\\S]*?)<\\/a>`, 'gi');
      const episodes = [];
      const seen = new Set();
      let m;
      while ((m = epRe.exec(html)) !== null) {
        const epUrl = m[1];
        const label = stripTags(m[2]);
        if (seen.has(epUrl) && !label) continue;
        if (seen.has(epUrl)) {
          const existing = episodes.find((e) => e.url === epUrl);
          if (existing && !existing.hasLabel && label) {
            existing.title = label;
            existing.hasLabel = true;
          }
          continue;
        }
        seen.add(epUrl);
        const slug = epUrl.split('/').filter(Boolean).pop() || '';
        const pm = (label + ' ' + slug).match(/(?:part|ep|episode)[-_ ]*(\d+)/i);
        episodes.push({
          season: 1,
          ep: pm ? Number(pm[1]) : episodes.length + 1,
          title: label || slug,
          hasLabel: Boolean(label),
          url: epUrl,
        });
      }

      return {
        meta,
        links,
        seasons: buildLazySeasons(episodes),
      };
    },
  };
}

const PROVIDERS = {
  // === بخش با فیلترشکن (Filtered / VPN Required) ===
  farsihub: {
    name: 'FarsiHub',
    domain: 'monclerjakkejacket.com',
    vpnRequired: true,
    note: 'REST وردپرس + MP4 مستقیم روی stream.farsicdn.co',
    ...wpSearchAndEmbed('https://monclerjakkejacket.com'),
  },

  iranianmoviebox: {
    name: 'IranianMovieBox',
    domain: 'ispanechannel.it.com',
    vpnRequired: true,
    note: 'REST وردپرس + MP4 مستقیم روی stream.farsicdn.co',
    ...wpSearchAndEmbed('https://ispanechannel.it.com'),
  },

  farsiland: {
    name: 'FarsiLand',
    domain: 'farsiland.com',
    vpnRequired: true,
    note: 'جستجوی HTML + POST /get/ + MP4 روی dl.farsiland.buzz',
    async search(q) {
      const base = 'https://farsiland.com';
      const res = await httpFetch(`${base}/?s=${encodeURIComponent(q)}`, {
        headers: { Accept: 'text/html', Referer: `${base}/` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
      const items = [];
      const seen = new Set();

      for (const art of articles) {
        const linkMatch = art.match(/href=["'](https?:\/\/farsiland\.com\/(movies|tvshows)\/[a-z0-9-]+\/?)["']/i);
        if (!linkMatch) continue;
        const url = linkMatch[1];
        if (seen.has(url)) continue;
        seen.add(url);
        const isSeries = linkMatch[2].toLowerCase() === 'tvshows';
        const imgMatch = art.match(/<img[^>]+(?:data-src|src)=["']([^"']+)["'][^>]*>/i);
        const altMatch = art.match(/<img[^>]+alt=["']([^"']*)["']/i);
        const titleMatch = art.match(/<(?:h2|h3|div)[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]*?)<\/(?:h2|h3|div)>/i);
        const title = stripTags(titleMatch?.[1] || altMatch?.[1] || url.split('/').filter(Boolean).pop());
        items.push({
          id: url,
          title,
          url,
          poster: imgMatch && !imgMatch[1].startsWith('data:') ? absUrl(base, imgMatch[1]) : '',
          type: isSeries ? 'سریال' : 'فیلم',
          mediaType: isSeries ? 'series' : 'movie',
        });
      }

      if (items.length === 0) {
        const rawLinks = uniq(html.match(/https?:\/\/farsiland\.com\/(?:movies|tvshows)\/[a-z0-9-]+\/?/gi) || []);
        for (const url of rawLinks) {
          const isSeries = url.includes('/tvshows/');
          items.push({
            id: url,
            title: url.split('/').filter(Boolean).pop(),
            url,
            poster: '',
            type: isSeries ? 'سریال' : 'فیلم',
            mediaType: isSeries ? 'series' : 'movie',
          });
        }
      }
      return { items };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Accept: 'text/html', Referer: 'https://farsiland.com/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);

      const episodes = [];
      const seenEp = new Set();
      const lis = html.match(/<li[\s\S]*?<\/li>/gi) || [];
      for (const li of lis) {
        const epMatch = li.match(/href=["'](https?:\/\/farsiland\.com\/episodes\/[a-z0-9-]+\/?)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!epMatch) continue;
        const epUrl = epMatch[1];
        if (seenEp.has(epUrl)) continue;
        seenEp.add(epUrl);
        const numMatch = li.match(/class=["'][^"']*numerando[^"']*["'][^>]*>\s*(\d+)\s*[-–]\s*(\d+)\s*</i);
        const thumbMatch = li.match(/data-src=["']([^"']+)["']|<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
        const epTitle = stripTags(epMatch[2]);
        episodes.push({
          season: numMatch ? Number(numMatch[1]) : 1,
          ep: numMatch ? Number(numMatch[2]) : episodes.length + 1,
          title: epTitle || epUrl.split('/').filter(Boolean).pop(),
          url: epUrl,
          thumb: thumbMatch ? (thumbMatch[1] || thumbMatch[2] || '') : '',
        });
      }

      if (episodes.length === 0) {
        const epUrls = uniq(html.match(/https?:\/\/farsiland\.com\/episodes\/[a-z0-9-]+\/?/gi) || []);
        epUrls.forEach((epUrl, i) => {
          episodes.push({ season: 1, ep: i + 1, title: epUrl.split('/').filter(Boolean).pop(), url: epUrl });
        });
      }

      const fileIds = [];
      const fidRe = /name=["']fileid["'][^>]*value=["']([^"']+)["']|value=["']([^"']+)["'][^>]*name=["']fileid["']/gi;
      let m;
      while ((m = fidRe.exec(html)) !== null) {
        const fid = m[1] || m[2];
        if (fid && !fileIds.includes(fid)) fileIds.push(fid);
      }

      const resolved = await Promise.allSettled(
        fileIds.map(async (fid) => {
          const postRes = await httpFetch('https://farsiland.com/get/', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Referer: url,
              Origin: 'https://farsiland.com',
            },
            body: new URLSearchParams({ fileid: fid }).toString(),
          });
          if (!postRes.ok) return [];
          return extractMediaLinks(postRes.text);
        })
      );

      const links = [];
      const seen = new Set();
      for (const r of resolved) {
        if (r.status === 'fulfilled') {
          for (const l of r.value) {
            if (!seen.has(l.url)) {
              seen.add(l.url);
              links.push(l);
            }
          }
        }
      }

      return { meta, links, seasons: buildLazySeasons(episodes) };
    },
  },

  donyayeserial: {
    name: 'DonyayeSerial',
    domain: 'donyayeserial-new1.top',
    vpnRequired: true,
    note: 'live_func + بازنویسی دامنه به fardadkhodro-host.top',
    async initSession(force = false) {
      if (!force && sessionCache.donyayeNonce.value && Date.now() < sessionCache.donyayeNonce.expiresAt) {
        return sessionCache.donyayeNonce;
      }
      const headers = {};
      if (sessionCache.donyayeNonce.cookie) headers.Cookie = sessionCache.donyayeNonce.cookie;
      let res = await httpFetch('https://donyayeserial-new1.top/', { headers });
      let cookie = sessionCache.donyayeNonce.cookie || '';
      if (res.status === 418) {
        const cm = res.text.match(/_dgjsc=([^;"'\s]+)/);
        if (cm) {
          cookie = `_dgjsc=${cm[1]}`;
          res = await httpFetch('https://donyayeserial-new1.top/', { headers: { Cookie: cookie } });
        }
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const m = res.text.match(/ajax_public_OBJ\s*=\s*(\{[^}]+\})/);
      if (!m) throw new Error('ajax_public_OBJ nonce پیدا نشد');
      const nonce = JSON.parse(m[1]).nonce;
      sessionCache.donyayeNonce = { value: nonce, cookie, expiresAt: Date.now() + 4 * 60 * 1000 };
      return sessionCache.donyayeNonce;
    },

    rewriteCdn(rawUrl) {
      let u = rawUrl;
      u = u.replace(/http:\/\/serialblog\.net/gi, 'https://serialblog.net');
      u = u.replace(/https:\/\/serialblog\.net/gi, 'https://serialblog1.top');
      u = u.replace(/iran-onemovies-dcenter\.com/gi, 'fardadkhodro-host.top');
      u = u.replace(/dls8\.varzeshha3-uploader\.top/gi, 'dls5.fardadkhodro-host.top/dl8');
      u = u.replace(/varzeshha3-uploader\.top/gi, 'fardadkhodro-host.top');
      u = u.replace(/irankala-dlhost-th\.top/gi, 'fardadkhodro-host.top');
      u = u.replace(/digi-kala-center-vip\.top/gi, 'fardadkhodro-host.top');
      return u;
    },

    async search(q) {
      const sess = await this.initSession(false);
      const headers = { Referer: 'https://donyayeserial-new1.top/', 'X-Requested-With': 'XMLHttpRequest' };
      if (sess.cookie) headers.Cookie = sess.cookie;
      const endpoint = `https://donyayeserial-new1.top/wp-admin/admin-ajax.php?action=live_func&nonce=${encodeURIComponent(sess.value)}&keyword=${encodeURIComponent(q)}`;
      const res = await httpFetch(endpoint, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blocks = res.text.match(/<a\b[^>]*class=["'][^"']*itemFetched[^"']*["'][\s\S]*?<\/a>/gi) || [];
      const items = [];
      const seen = new Set();
      for (const b of blocks) {
        const href = b.match(/href=["']([^"']+)["']/i)?.[1];
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const poster = b.match(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/i)?.[1] || '';
        const alt = b.match(/<img[^>]+alt=["']([^"']*)["']/i)?.[1];
        const title = decodeHtml(alt || stripTags(b));
        const isSeries = href.includes('/series/');
        items.push({
          id: href,
          title,
          url: href,
          poster,
          type: isSeries ? 'سریال' : 'فیلم',
          mediaType: isSeries ? 'series' : 'movie',
        });
      }
      return { items };
    },

    async details({ url }) {
      const sess = sessionCache.donyayeNonce;
      const headers = { Referer: 'https://donyayeserial-new1.top/' };
      if (sess.cookie) headers.Cookie = sess.cookie;
      const res = await httpFetch(url, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const rawLinks = extractMediaLinks(html).map((l) => ({ ...l, url: this.rewriteCdn(l.url) }));

      const boxMatch = html.match(/class=["'][^"']*download_box[^"']*["'][\s\S]*/i);
      const dirLinks = [];
      const seenUrls = new Set(rawLinks.map((x) => x.url));
      if (boxMatch) {
        const hrefs = boxMatch[0].match(/href=["'](https?:\/\/[^"']+)["']/gi) || [];
        for (const h of hrefs) {
          const raw = h.slice(6, -1);
          if (!/(uploader|dlhost|vip\.top|fardadkhodro|serialblog)/i.test(raw)) continue;
          const rewritten = this.rewriteCdn(raw);
          if (seenUrls.has(rewritten)) continue;
          seenUrls.add(rewritten);
          const sm = rewritten.match(/\/S(\d{1,2})\//i);
          dirLinks.push({
            url: rewritten,
            label: `${sm ? `فصل ${Number(sm[1])} • ` : ''}پوشه فایل‌ها`,
            filename: rewritten.split('/').slice(-2).join('/'),
          });
        }
      }

      const grouped = groupLinksBySeason([...rawLinks, ...dirLinks]);
      return { meta, ...grouped };
    },
  },

  filmkio: {
    name: 'FilmKio',
    domain: 'filmkio.run',
    vpnRequired: true,
    note: 'AJAX searchStr + REST route/dlbox',
    async search(q) {
      const endpoint = `https://filmkio.run/wp-admin/admin-ajax.php?action=searchStr&str=${encodeURIComponent(q)}&log_failed_search=0`;
      const res = await httpFetch(endpoint, {
        method: 'POST',
        headers: { Referer: 'https://filmkio.run/', 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = JSON.parse(res.text);
      const items = (data.items || []).map((it) => ({
        id: it.permalink,
        title: stripTags(it.title || ''),
        url: it.permalink,
        poster: it.poster || '',
        type: it.genre || 'فیلم/سریال',
        mediaType: 'movie',
        year: it.release || '',
        rating: it.imdb_rate || '',
        meta: [it.release, it.imdb_rate ? `IMDb ${it.imdb_rate}` : '', it.genre].filter(Boolean).join(' • '),
      }));
      return { items };
    },

    async latest() {
      const [mRes, sRes] = await Promise.allSettled([
        httpFetch('https://filmkio.run/wp-json/site/v1/route/latestMovies', { headers: { Accept: 'application/json' } }),
        httpFetch('https://filmkio.run/wp-json/site/v1/route/updatedSeries', { headers: { Accept: 'application/json' } }),
      ]);
      const mapRow = (it, mediaType) => ({
        id: it.permalink,
        title: stripTags(it.title || ''),
        url: it.permalink,
        poster: it.thumbnail || it.poster || '',
        type: mediaType === 'series' ? 'سریال' : 'فیلم',
        mediaType,
        year: it.release || '',
        rating: it.imdb_rate || '',
        synopsis: stripTags(it.plot || ''),
        meta: [it.release, it.imdb_rate ? `IMDb ${it.imdb_rate}` : '', it.badge].filter(Boolean).join(' • '),
      });
      const movies = mRes.status === 'fulfilled' && mRes.value.ok ? (JSON.parse(mRes.value.text) || []).map((x) => mapRow(x, 'movie')) : [];
      const series = sRes.status === 'fulfilled' && sRes.value.ok ? (JSON.parse(sRes.value.text) || []).map((x) => mapRow(x, 'series')) : [];
      return { movies, series };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Referer: 'https://filmkio.run/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const pid = html.match(/postid-(\d+)/)?.[1];
      const nonce = html.match(/"dlbox_nonce"\s*:\s*"([^"]+)"/)?.[1] || '';

      const links = extractMediaLinks(html);
      const seen = new Set(links.map((x) => x.url));

      if (pid) {
        const dlUrl = `https://filmkio.run/wp-json/site/v1/route/dlbox?postID=${pid}${nonce ? `&nonce=${encodeURIComponent(nonce)}` : ''}`;
        const dlRes = await httpFetch(dlUrl, { headers: { Accept: 'application/json', Referer: url } });
        if (dlRes.ok) {
          const arr = JSON.parse(dlRes.text);
          if (Array.isArray(arr)) {
            for (const row of arr) {
              if (!row?.link) continue;
              const isPricing = row.link.includes('/pricing');
              const label = [row.quality, row.version_label, row.size, row.encode].filter(Boolean).join(' • ');
              const key = `${row.link}::${label}`;
              if (!seen.has(key)) {
                seen.add(key);
                links.push({
                  url: row.link,
                  label: isPricing ? `${label} (اشتراکی: ${row.text_btn_dl_link || 'خرید اشتراک'})` : label,
                  filename: isPricing ? row.link : getFilename(row.link),
                  locked: isPricing,
                });
              }
            }
          }
        }
      }

      const grouped = groupLinksBySeason(links);
      return { meta, ...grouped };
    },
  },

  namakade: {
    name: 'Namakade',
    domain: 'namakade.com',
    vpnRequired: true,
    note: 'جستجوی زنده HTML (/search?page=livesearch) + آینه‌های MP4/HLS',
    async search(q) {
      const base = 'https://namakade.com';
      const res = await httpFetch(`${base}/search?page=livesearch&searchField=${encodeURIComponent(q)}`, {
        headers: { Accept: 'text/html,*/*', Referer: `${base}/` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blocks = res.text.split(/class=["'][^"']*searchResultHold[^"']*["']/i).slice(1);
      const items = [];
      const seen = new Set();

      for (const block of blocks) {
        const href = block.match(/<a\s[^>]*href=["']([^"']+)["']/i)?.[1];
        if (!href) continue;
        const fullUrl = absUrl(`${base}/`, href);
        let pathname = '';
        try { pathname = new URL(fullUrl).pathname; } catch { continue; }
        if (!pathname || pathname === '/' || seen.has(pathname)) continue;
        seen.add(pathname);

        const nameHtml = block.match(/class=["']searchTxtHold["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
        const imgSrc = block.match(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/i)?.[1] || '';
        const isSeries = /^\/(series|shows?)\//i.test(pathname);
        items.push({
          id: pathname,
          title: stripTags(nameHtml) || pathname,
          url: fullUrl,
          poster: imgSrc ? absUrl(`${base}/`, imgSrc) : '',
          type: isSeries ? 'سریال' : 'فیلم',
          mediaType: isSeries ? 'series' : 'movie',
        });
      }
      return { items };
    },

    async details({ url }) {
      const base = 'https://namakade.com';
      const res = await httpFetch(url, { headers: { Accept: 'text/html,*/*', Referer: `${base}/` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const links = extractMediaLinks(html);

      const episodes = [];
      const parsed = new URL(url);
      if (/^\/(series|shows?)\/[^/]+\/?$/i.test(parsed.pathname)) {
        const epPathBase = parsed.pathname.replace(/\/$/, '') + '/episodes/';
        const seenEp = new Set();
        const re = new RegExp(`href=["']([^"']*${epPathBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^"']+)["']`, 'gi');
        let m;
        while ((m = re.exec(html)) !== null) {
          const epUrl = absUrl(`${base}/`, m[1]);
          if (seenEp.has(epUrl)) continue;
          seenEp.add(epUrl);
          const slug = epUrl.split('/').filter(Boolean).pop() || '';
          const nm = slug.match(/(\d+)$/);
          episodes.push({
            season: 1,
            ep: nm ? Number(nm[1]) : 1,
            title: `قسمت ${nm ? Number(nm[1]) : 1} (${slug})`,
            url: epUrl,
          });
        }
      }

      return { meta, links, seasons: buildLazySeasons(episodes) };
    },
  },

  // === بخش بدون فیلترشکن (Direct / No VPN) ===
  dornatv1: {
    name: 'DornaTV',
    domain: 'dornatv1.top',
    vpnRequired: false,
    note: 'ajaxSearch با nonce + لینک مستقیم امضادار parsdl.top / dldorna.top',
    async getNonce(force = false) {
      if (!force && sessionCache.dornatvNonce.value && Date.now() < sessionCache.dornatvNonce.expiresAt) {
        return sessionCache.dornatvNonce.value;
      }
      const res = await httpFetch('https://dornatv1.top/');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const m = res.text.match(/ajax_var\s*=\s*(\{[^}]+\})/);
      if (!m) throw new Error('ajax_var nonce پیدا نشد');
      const nonce = JSON.parse(m[1]).nonce;
      sessionCache.dornatvNonce = { value: nonce, expiresAt: Date.now() + 4 * 60 * 1000 };
      return nonce;
    },

    async search(q) {
      let nonce = await this.getNonce(false);
      let res = await httpFetch('https://dornatv1.top/wp-admin/admin-ajax.php', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://dornatv1.top/',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ action: 'ajaxSearch', s: q, nonce }).toString(),
      });
      if (res.status === 403 || res.text.trim() === '-1') {
        nonce = await this.getNonce(true);
        res = await httpFetch('https://dornatv1.top/wp-admin/admin-ajax.php', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: 'https://dornatv1.top/',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams({ action: 'ajaxSearch', s: q, nonce }).toString(),
        });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blocks = res.text.match(/<a\b[^>]*class=["'][^"']*searchResultItem[^"']*["'][\s\S]*?<\/a>/gi) || [];
      const items = [];
      const seen = new Set();
      for (const b of blocks) {
        const href = b.match(/href=["']([^"']+)["']/i)?.[1];
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const title = decodeHtml(b.match(/title=["']([^"']*)["']/i)?.[1] || stripTags(b));
        const poster = b.match(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/i)?.[1] || '';
        const isSeries = /سریال|series/i.test(title + href);
        items.push({
          id: href,
          title,
          url: href,
          poster,
          type: isSeries ? 'سریال' : 'فیلم',
          mediaType: isSeries ? 'series' : 'movie',
        });
      }
      return { items };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Referer: 'https://dornatv1.top/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const meta = extractMeta(res.text);
      const grouped = groupLinksBySeason(extractMediaLinks(res.text));
      return { meta, ...grouped };
    },
  },

  f2mb: {
    name: 'Film2Media (f2mb)',
    domain: 'www.f2mb.top',
    vpnRequired: false,
    note: 'جستجوی Meilisearch (/quick-search) + MKV روی *.abrtech.top',
    async search(q) {
      const res = await httpFetch('https://www.f2mb.top/quick-search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://www.f2mb.top/',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ q, sort: 'modified_at:desc' }).toString(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const arr = JSON.parse(res.text);
      return {
        items: (Array.isArray(arr) ? arr : []).slice(0, 15).map((hit) => {
          const relUrl = hit.url || '';
          const poster = hit.image ? absUrl('https://www.f2mb.top', hit.image) : '';
          const isSeries = relUrl.includes('/series/');
          return {
            id: String(hit.post_id || hit.id || relUrl),
            title: hit.title || hit.title_fa || '',
            subtitle: hit.title_fa || '',
            url: absUrl('https://www.f2mb.top', relUrl),
            poster,
            type: isSeries ? 'سریال' : 'فیلم',
            mediaType: isSeries ? 'series' : 'movie',
            rating: hit.rating ? String(hit.rating) : '',
            year: hit.year ? String(hit.year) : '',
            meta: [hit.imdb_id, hit.is_dubbled ? 'دوبله' : ''].filter(Boolean).join(' • '),
          };
        }),
      };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Referer: 'https://www.f2mb.top/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const meta = extractMeta(res.text);
      const grouped = groupLinksBySeason(extractMediaLinks(res.text));
      return { meta, ...grouped };
    },
  },

  hexdl: {
    name: 'HexDL',
    domain: 'hexdl.com',
    vpnRequired: false,
    note: 'REST /wp-json/hexdl/v1/search + h3x.ir / gapfilm.ir',
    async latest() {
      const res = await httpFetch('https://hexdl.com/wp-json/hex/v1/archive?page=1&per_page=12&sort=newest', {
        headers: { Accept: 'application/json', Referer: 'https://hexdl.com/' },
      });
      if (/lsrecaptcha|Bot Verification/i.test(res.text)) return { items: [] };
      if (!res.ok) return { items: [] };
      const data = JSON.parse(res.text);
      const html = data.html || '';
      const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
      const items = [];
      for (const art of articles) {
        const link = art.match(/href=["'](https:\/\/hexdl\.com\/[^"']+)["']/i)?.[1];
        if (!link) continue;
        const img = art.match(/<img[^>]+src=["']([^"']+)["'][^>]*>/i)?.[1] || '';
        const title = stripTags(art.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i)?.[1] || '');
        const isSeries = /سریال|series/i.test(title + link);
        items.push({
          id: link,
          title: title || link.split('/').filter(Boolean).pop(),
          url: link,
          poster: img ? (img.replace(/-\d+x\d+(?=\.[a-z]+$)/i, '')) : '',
          posterFallback: img,
          type: isSeries ? 'سریال' : 'فیلم',
          mediaType: isSeries ? 'series' : 'movie',
        });
      }
      return { items };
    },
    async search(q) {
      const res = await httpFetch(`https://hexdl.com/wp-json/hexdl/v1/search?q=${encodeURIComponent(q)}&limit=12`, {
        headers: { Accept: 'application/json', Referer: 'https://hexdl.com/' },
      });
      if (/lsrecaptcha|Bot Verification/i.test(res.text)) {
        throw new Error('چالش ضدربات LiteSpeed (lsrecaptcha) برای این IP فعال شده است');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = JSON.parse(res.text);
      const list = data.items || data.results || (Array.isArray(data) ? data : []);
      return {
        items: list.map((x) => {
          const thumb = x.thumb || x.poster || x.image || x.thumbnail || x.cover || '';
          const fullPoster = thumb ? thumb.replace(/-\d+x\d+(?=\.[a-z]+$)/i, '') : '';
          const isSeries = /سریال|series/i.test(`${x.type_label || ''} ${x.type || ''} ${x.link || ''}`);
          return {
            id: String(x.id || x.url || x.permalink || x.link || x.slug),
            title: stripTags(x.title || x.name || ''),
            url: x.url || x.permalink || x.link || '',
            poster: fullPoster || thumb,
            posterFallback: thumb,
            type: x.type_label || x.type || 'فیلم/سریال',
            mediaType: isSeries ? 'series' : 'movie',
            year: x.year || '',
            rating: x.rate || x.imdb || x.imdb_rate || '',
            synopsis: stripTags(x.plot || x.excerpt || ''),
            meta: [x.year, x.rate ? `IMDb ${x.rate}` : (x.imdb || x.imdb_rate)].filter(Boolean).join(' • '),
          };
        }),
      };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Referer: 'https://hexdl.com/' } });
      if (/lsrecaptcha|Bot Verification/i.test(res.text)) {
        throw new Error('چالش ضدربات LiteSpeed (lsrecaptcha) برای این IP فعال شده است');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const media = extractMediaLinks(html);
      const h3x = uniq(html.match(/https?:\/\/h3x\.ir\/[^"'\s<>]+/gi) || []).filter(
        (u) => !media.some((m) => m.url === u)
      );
      const extra = h3x.map((u) => ({
        url: u,
        label: u.includes('/g/s/') ? 'استریم (ریدایرکت 302)' : u.includes('/g/d/') ? 'دانلود (ریدایرکت 302 به GapFilm)' : guessQuality(u),
        filename: u.split('/').slice(-2).join('/'),
      }));
      const grouped = groupLinksBySeason([...media, ...extra]);
      return { meta, ...grouped };
    },
  },

  cartoonflix: {
    name: 'CartoonFlix',
    domain: 'cartoonflix.ir',
    vpnRequired: false,
    note: 'REST وردپرس + دانلود GapFilm + پخش آنلاین (/playonline/)',
    async search(q, { perPage = 15 } = {}) {
      const base = 'https://cartoonflix.ir';
      const url = `${base}/wp-json/wp/v2/posts?${q ? `search=${encodeURIComponent(q)}&` : ''}per_page=${perPage}&_fields=id,slug,title,excerpt,type_of_post,yoast_head_json.og_image`;
      const res = await httpFetch(url, {
        headers: { Accept: 'application/json', 'Accept-Language': 'fa,en-US;q=0.8,en;q=0.6', Referer: `${base}/` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = JSON.parse(res.text);
      return {
        items: (Array.isArray(list) ? list : []).map((p) => {
          const isSeries = Array.isArray(p.type_of_post) && p.type_of_post.includes(48);
          return {
            id: String(p.id),
            title: stripTags(p.title?.rendered || p.slug || ''),
            url: `${base}/?p=${p.id}`,
            poster: p.yoast_head_json?.og_image?.[0]?.url || '',
            type: isSeries ? 'سریال' : 'فیلم',
            mediaType: isSeries ? 'series' : 'movie',
            synopsis: stripTags(p.excerpt?.rendered || '').slice(0, 220),
            meta: p.slug && /^tt\d+/.test(p.slug) ? p.slug : '',
          };
        }),
      };
    },

    extractPlaySources(html) {
      const cleaned = html.replace(/\\\//g, '/');
      const fallbackLabels = new Map();
      const qMatch = cleaned.match(/qualityFallbackLinks\s*=\s*JSON\.parse\('([^']+)'\)/);
      if (qMatch) {
        try {
          const arr = JSON.parse(qMatch[1]);
          for (const item of arr) {
            if (item?.url) fallbackLabels.set(item.url, stripTags(item.html || ''));
          }
        } catch {}
      }
      const raw = cleaned.match(/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4|mkv)(?:\?[^"'\s<>\\]*)?/gi) || [];
      return uniq(raw.map((u) => decodeHtml(u)))
        .filter((u) => {
          if (u.includes('gapfilm.ir/download/')) return false;
          try {
            return !/(^|\.)salamcinama\.ir$/i.test(new URL(u).hostname);
          } catch {
            return true;
          }
        })
        .map((u) => ({
          url: u,
          label: fallbackLabels.get(u) || (u.includes('.m3u8') ? 'HLS (.m3u8)' : guessQuality(u)),
          filename: getFilename(u),
        }));
    },

    async details({ url }) {
      const base = 'https://cartoonflix.ir';
      if (url.includes('/playonline/')) {
        const res = await httpFetch(url, { headers: { Accept: 'text/html', Referer: `${base}/` }, timeoutMs: 20000 });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { links: this.extractPlaySources(res.text), seasons: [] };
      }

      const postId = url.match(/[?&]p=(\d+)/)?.[1];
      const res = await httpFetch(url, { headers: { Accept: 'text/html', Referer: `${base}/` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const pid = postId || html.match(/postid-(\d+)/)?.[1];

      const qMap = { '5': '1080p', '4': '720p', '3': '480p', '2': '360p', '1': '240p' };
      const links = [];
      const seenLinks = new Set();

      const gapMatches = html.match(/https?:\/\/[^"'\s<>]*gapfilm\.ir\/download\/[^"'\s<>]+/gi) || [];
      for (const rawG of uniq(gapMatches.map((u) => decodeHtml(u)))) {
        const qCode = rawG.match(/[?&]quality=(\d+)/)?.[1];
        const qLabel = qMap[qCode] || '';
        if (!seenLinks.has(rawG)) {
          seenLinks.add(rawG);
          links.push({ url: rawG, label: `GapFilm دانلود${qLabel ? ` • ${qLabel}` : ''}`, filename: rawG.split('?')[0].split('/').pop() });
        }
      }

      const episodes = [];
      const tabRe = /<div[^>]+class=["'][^"']*tab-pane[^"']*["'][^>]*id=["']s(\d+)["'][^>]*>([\s\S]*?)(?=<div[^>]+class=["'][^"']*tab-pane|$)/gi;
      let tabMatch;
      const toEnDigits = (s) => s.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
      while ((tabMatch = tabRe.exec(html)) !== null) {
        const season = Number(tabMatch[1]);
        const block = tabMatch[2];
        const epBlocks = block.match(/<div[^>]+class=["'][^"']*download_item[^"']*["'][\s\S]*?(?=<div[^>]+class=["'][^"']*download_item|$)/gi) || [];
        const rawNums = epBlocks.map((eb) => {
          const info = eb.match(/class=["'][^"']*download_info[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
          const nm = toEnDigits(stripTags(info)).match(/قسمت\s*(\d+)/);
          return nm ? Number(nm[1]) : 0;
        });
        const useIndex = rawNums.some((n) => n === 0 || n > epBlocks.length);
        epBlocks.forEach((_, idx) => {
          const epNum = useIndex ? idx + 1 : rawNums[idx];
          if (pid) {
            episodes.push({
              season,
              ep: epNum,
              title: `قسمت ${epNum}`,
              url: `${base}/playonline/?id=${pid}&season=${season}&ep=${epNum}`,
            });
          }
        });
      }

      if (episodes.length === 0 && pid) {
        try {
          const playRes = await httpFetch(`${base}/playonline/?id=${pid}&row=1`, { headers: { Accept: 'text/html', Referer: url }, timeoutMs: 20000 });
          if (playRes.ok) {
            for (const pl of this.extractPlaySources(playRes.text)) {
              if (!seenLinks.has(pl.url)) {
                seenLinks.add(pl.url);
                links.push(pl);
              }
            }
          }
        } catch {}
      }

      return { meta, links, seasons: buildLazySeasons(episodes) };
    },
  },

  farsiplex: {
    name: 'FarsiPlex',
    domain: 'farsiplex.com',
    vpnRequired: false,
    note: 'قالب DooPlay (جستجوی HTML + /wp-json/dooplayer/v2/)',
    async search(q) {
      const base = 'https://farsiplex.com';
      const res = await httpFetch(`${base}/?s=${encodeURIComponent(q)}`, {
        headers: { Accept: 'text/html,*/*', Referer: `${base}/` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
      const items = [];
      const seen = new Set();

      for (const art of articles) {
        const lm = art.match(/href=["'](?:https?:\/\/[^"'/]+)?\/(movie|tvshow)\/([a-z0-9][a-z0-9-]*)\/?["']/i);
        if (!lm) continue;
        const kind = lm[1].toLowerCase();
        const slug = lm[2];
        if (slug === 'page' || slug === 'feed') continue;
        const fullUrl = `${base}/${kind}/${slug}/`;
        if (seen.has(fullUrl)) continue;
        seen.add(fullUrl);
        const imgs = [...art.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["'][^>]*>/gi)]
          .map((m) => m[1])
          .filter((u) => !/(logo|favicon|avatar|emoji)/i.test(u));
        const alt = art.match(/<img[^>]+alt=["']([^"']*)["']/i)?.[1];
        const title = stripTags(alt || slug.replace(/-\d{4}$/, '').replace(/-/g, ' '));
        items.push({
          id: fullUrl,
          title,
          url: fullUrl,
          poster: imgs[0] ? absUrl(base, imgs[0]) : '',
          type: kind === 'tvshow' ? 'سریال' : 'فیلم',
          mediaType: kind === 'tvshow' ? 'series' : 'movie',
        });
      }

      if (items.length === 0) {
        const re = /href=["'](?:https?:\/\/[^"'/]+)?\/(movie|tvshow)\/([a-z0-9][a-z0-9-]*)\/?["']/gi;
        let m;
        while ((m = re.exec(html)) !== null) {
          const kind = m[1].toLowerCase();
          const slug = m[2];
          if (slug === 'page' || slug === 'feed') continue;
          const fullUrl = `${base}/${kind}/${slug}/`;
          if (seen.has(fullUrl)) continue;
          seen.add(fullUrl);
          items.push({
            id: fullUrl,
            title: slug.replace(/-\d{4}$/, '').replace(/-/g, ' '),
            url: fullUrl,
            poster: '',
            type: kind === 'tvshow' ? 'سریال' : 'فیلم',
            mediaType: kind === 'tvshow' ? 'series' : 'movie',
          });
        }
      }
      return { items };
    },

    async details({ url }) {
      const base = 'https://farsiplex.com';
      const res = await httpFetch(url, { headers: { Accept: 'text/html,*/*', Referer: `${base}/` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);

      if (url.includes('/tvshow/')) {
        const episodes = [];
        const seen = new Set();
        const lis = html.match(/<li[\s\S]*?<\/li>/gi) || [];
        for (const li of lis) {
          const numMatch = li.match(/class=["'][^"']*numerando[^"']*["'][^>]*>\s*(\d+)\s*[-–]\s*(\d+)\s*</i);
          const epMatch = li.match(/href=["']([^"']*\/episode\/([a-z0-9-]+)\/?)["'][^>]*>([\s\S]*?)<\/a>/i);
          if (!numMatch || !epMatch) continue;
          const epUrl = absUrl(base, epMatch[1]);
          if (seen.has(epUrl)) continue;
          seen.add(epUrl);
          const epName = stripTags(epMatch[3]);
          episodes.push({
            season: Number(numMatch[1]),
            ep: Number(numMatch[2]),
            title: epName || `قسمت ${numMatch[2]}`,
            url: epUrl,
          });
        }
        return { meta, links: [], seasons: buildLazySeasons(episodes) };
      }

      const pid =
        html.match(/postid-(\d+)/)?.[1] ||
        html.match(/data-post=["'](\d+)["']/)?.[1] ||
        html.match(/data-id=["'](\d+)["']/)?.[1];
      if (!pid) return { meta, links: extractMediaLinks(html), seasons: [] };

      const dooType = url.includes('/episode/') ? 'tv' : 'movie';
      const links = [];
      const seen = new Set();
      for (let n = 1; n <= 4; n++) {
        const r = await httpFetch(`${base}/wp-json/dooplayer/v2/${pid}/${dooType}/${n}`, {
          headers: { Accept: 'application/json', Referer: url },
          timeoutMs: 10000,
        });
        if (!r.ok) break;
        let embed = '';
        try {
          embed = JSON.parse(r.text)?.embed_url || '';
        } catch {
          break;
        }
        if (!embed) break;
        embed = absUrl(`${base}/`, embed);
        try {
          if (new URL(embed).hostname !== new URL(base).hostname) continue;
        } catch {
          continue;
        }
        const embRes = await httpFetch(embed, { headers: { Accept: 'text/html,*/*', Referer: url } });
        if (!embRes.ok) continue;

        const fileRe = /"file2?"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
        let fm;
        while ((fm = fileRe.exec(embRes.text)) !== null) {
          try {
            const fUrl = JSON.parse(`"${fm[1]}"`);
            if (fUrl.startsWith('http') && !seen.has(fUrl)) {
              seen.add(fUrl);
              links.push({ url: fUrl, label: `سرور ${n} • ${guessQuality(fUrl)}`, filename: getFilename(fUrl) });
            }
          } catch {}
        }
        try {
          const srcParam = new URL(embed).searchParams.get('source');
          if (srcParam && srcParam.startsWith('http') && !seen.has(srcParam)) {
            seen.add(srcParam);
            links.push({ url: srcParam, label: `سرور ${n} • ${guessQuality(srcParam)}`, filename: getFilename(srcParam) });
          }
        } catch {}
      }

      return { meta, links, seasons: [] };
    },
  },

  film2movie: {
    name: 'Film2Movie',
    domain: 'www.film2movie.asia',
    vpnRequired: false,
    note: 'REST وردپرس + لینک‌های HTML (بازنویسی https://ftk.pw به http://)',
    async search(q, { perPage = 15 } = {}) {
      const base = 'https://www.film2movie.asia';
      const url = `${base}/wp-json/wp/v2/posts?${q ? `search=${encodeURIComponent(q)}&` : ''}per_page=${perPage}&_fields=id,link,title,excerpt,yoast_head_json.og_image`;
      const res = await httpFetch(url, {
        headers: { Accept: 'application/json', Referer: `${base}/` },
        timeoutMs: 12000,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = JSON.parse(res.text);
      return {
        items: (Array.isArray(list) ? list : []).map((p) => {
          const title = stripTags(p.title?.rendered || '');
          const isSeries = title.includes('دانلود سریال');
          return {
            id: String(p.id),
            title,
            url: p.link,
            poster: p.yoast_head_json?.og_image?.[0]?.url || '',
            type: isSeries ? 'سریال' : 'فیلم',
            mediaType: isSeries ? 'series' : 'movie',
            synopsis: stripTags(p.excerpt?.rendered || '').slice(0, 220),
          };
        }),
      };
    },

    async details({ url }) {
      const res = await httpFetch(url, { headers: { Accept: 'text/html', Referer: 'https://www.film2movie.asia/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = res.text;
      const meta = extractMeta(html);
      const raw = html.match(/https?:\/\/[^"'\s<>]+?\.(?:mp4|mkv)(?:\?[^"'\s<>]*)?(?=["'\s<>])/gi) || [];
      const seen = new Set();
      const links = [];

      for (const r of raw) {
        let linkUrl = decodeHtml(r);
        let host = '';
        try {
          const parsed = new URL(linkUrl);
          host = parsed.hostname.toLowerCase();
          if (/(^|\.)upera\.tv$/.test(host)) continue;
          if (parsed.protocol === 'https:' && /(^|\.)ftk\.pw$/.test(host)) {
            parsed.protocol = 'http:';
            linkUrl = parsed.toString();
          }
        } catch {
          continue;
        }
        if (seen.has(linkUrl)) continue;
        seen.add(linkUrl);

        const isDub = /Farsi\.?Dub|\/Dub(?:bed)?\/|\.Dub(?:bed)?\.|\.Dub\.Film2movie/i.test(linkUrl) && !/trailer/i.test(linkUrl);
        const isIranOnly = /(^|\.)salamcinama\.ir$/.test(host);
        const q = linkUrl.match(/(2160|1080|720|576|480|360|240)p/i)?.[0] || '';
        const hevc = /(x265|HEVC)/i.test(linkUrl) ? 'HEVC' : '';
        const label = [q || 'لینک', hevc, isDub ? 'دوبله فارسی' : '', isIranOnly ? 'فقط IP ایران' : ''].filter(Boolean).join(' • ');
        links.push({
          url: linkUrl,
          label,
          filename: getFilename(linkUrl),
        });
      }

      const grouped = groupLinksBySeason(links);
      return { meta, ...grouped };
    },
  },

  persianhive: {
    name: 'PersianHive',
    domain: 'persianhive.com (ایندکس محلی)',
    vpnRequired: false,
    note: 'جستجو روی persianhive-index.js + HLS با Referer: https://persianhive.com/',
    norm(s) {
      return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    },
    addHttps(raw) {
      return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    },

    async search(q) {
      const nq = this.norm(q);
      const words = nq ? nq.split(/\s+/) : [];
      const compactQ = nq.replace(/\s+/g, '');
      const match = (it) => {
        if (words.length === 0) return true;
        const hay = `${this.norm(it.n)} ${this.norm(it.s)}`;
        return words.every((w) => hay.includes(w)) || hay.replace(/\s+/g, '').includes(compactQ);
      };

      const items = [];
      for (const s of persianhiveIndex.series || []) {
        if (!match(s)) continue;
        items.push({
          id: `series:${s.s}`,
          title: s.n,
          url: `persianhive:series:${s.s}`,
          poster: s.p ? this.addHttps(s.p) : '',
          type: 'سریال',
          mediaType: 'series',
          meta: `${(s.e || []).length} قسمت`,
        });
      }
      for (const m of persianhiveIndex.movies || []) {
        if (!match(m)) continue;
        items.push({
          id: `movie:${m.s}`,
          title: m.n,
          url: `persianhive:movie:${m.s}`,
          poster: m.p ? this.addHttps(m.p) : '',
          type: 'فیلم',
          mediaType: 'movie',
        });
      }
      return { items: items.slice(0, 30) };
    },

    async details({ url }) {
      const [, kind, slug] = url.split(':');
      if (kind === 'movie') {
        const movie = (persianhiveIndex.movies || []).find((m) => m.s === slug);
        if (!movie) throw new Error('فیلم در ایندکس یافت نشد');
        const link = this.addHttps(movie.u);
        return {
          meta: { poster: movie.p ? this.addHttps(movie.p) : '', synopsis: 'پخش از آرشیو PersianHive (نیازمند Referer)' },
          links: [{
            url: link,
            referer: 'https://persianhive.com/',
            label: /\.m3u8(\?|$)/i.test(link) ? 'HLS (.m3u8)' : 'MP4 مستقیم',
            filename: getFilename(link),
          }],
          seasons: [],
        };
      }

      if (kind === 'series') {
        const series = (persianhiveIndex.series || []).find((s) => s.s === slug);
        if (!series) throw new Error('سریال در ایندکس یافت نشد');
        const sorted = [...(series.e || [])].sort((a, b) => {
          const na = Number(a[0]);
          const nb = Number(b[0]);
          if (Number.isNaN(na) && Number.isNaN(nb)) return 0;
          if (Number.isNaN(na)) return 1;
          if (Number.isNaN(nb)) return -1;
          return na - nb;
        });
        const episodes = sorted.map(([epNum, raw]) => {
          const link = this.addHttps(raw);
          const isHls = /\.m3u8(\?|$)/i.test(link);
          return {
            season: 1,
            episode: Number(epNum) || 1,
            title: `قسمت ${epNum}`,
            links: [{
              url: link,
              referer: 'https://persianhive.com/',
              label: isHls ? 'HLS (.m3u8)' : 'MP4 مستقیم',
              filename: link.split('/').slice(-2).join('/'),
            }],
          };
        });
        return {
          meta: { poster: series.p ? this.addHttps(series.p) : '', synopsis: `${episodes.length} قسمت موجود در آرشیو PersianHive` },
          links: [],
          seasons: [{ season: 1, label: 'فصل ۱', episodes }],
        };
      }

      throw new Error('فرمت شناسه نامعتبر است');
    },
  },
};

const homeLimit = createLimit(3);

function parseDornaHome(html) {
  const items = [];
  const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
  const seen = new Set();
  for (const art of articles) {
    const href = art.match(/href=["'](https:\/\/dornatv1\.top\/[^"']+)["']/i)?.[1];
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const img = art.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] || '';
    const title = stripTags(art.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i)?.[1] || '');
    if (!title) continue;
    const isSeries = /سریال|series/i.test(title + href);
    items.push({
      id: href,
      title,
      url: href,
      poster: img,
      type: isSeries ? 'سریال' : 'فیلم',
      mediaType: isSeries ? 'series' : 'movie',
    });
  }
  return items;
}

function parseF2mbHome(html) {
  const items = [];
  const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
  const seen = new Set();
  for (const art of articles) {
    const href = art.match(/<a[^>]+href=["'](https:\/\/www\.f2mb\.top\/[^"']+)["'][^>]*class=["']stretched-link["']/i)?.[1]
      || art.match(/class=["']stretched-link["'][^>]+href=["'](https:\/\/www\.f2mb\.top\/[^"']+)["']/i)?.[1]
      || art.match(/href=["'](https:\/\/www\.f2mb\.top\/\d+\/[^"']+)["']/i)?.[1];
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const img = art.match(/data-splide-lazy=["']([^"']+)["']/i)?.[1]
      || art.match(/<img[^>]+src=["'](https:\/\/[^"']+)["']/i)?.[1]
      || '';
    const title = stripTags(art.match(/<h[23][^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h[23]>/i)?.[1] || '');
    if (!title) continue;
    const isSeries = href.includes('/series/');
    const dub = /دوبله فارسی/.test(art) ? 'دوبله فارسی' : '';
    items.push({
      id: href,
      title,
      url: href,
      poster: img,
      type: isSeries ? 'سریال' : 'فیلم',
      mediaType: isSeries ? 'series' : 'movie',
      meta: dub,
    });
  }
  return items;
}

function parseFarsiplexList(html) {
  const items = [];
  const links = [...html.matchAll(/href=["'](?:https?:\/\/[^"'/]+)?\/(movie|tvshow)\/([a-z0-9][a-z0-9-]*)\/?["']/gi)];
  const seen = new Set();
  for (const m of links) {
    const kind = m[1].toLowerCase();
    const slug = m[2];
    if (slug === 'page' || slug === 'feed') continue;
    const url = `https://farsiplex.com/${kind}/${slug}/`;
    if (seen.has(url)) continue;
    seen.add(url);
    // Find nearby poster
    const idx = m.index;
    const windowHtml = html.slice(Math.max(0, idx - 600), idx + 600);
    const img = windowHtml.match(/<img[^>]+(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/i)?.[1]
      || windowHtml.match(/<img[^>]+src=["']([^"']+)["'][^>]+>/i)?.[1]
      || '';
    const alt = windowHtml.match(/<img[^>]+alt=["']([^"']*)["']/i)?.[1];
    const title = stripTags(alt || slug.replace(/-\d{4}$/, '').replace(/-/g, ' '));
    const isSeries = kind === 'tvshow';
    items.push({
      id: url,
      title,
      url,
      poster: img && !img.startsWith('data:') ? absUrl('https://farsiplex.com', img) : '',
      type: isSeries ? 'سریال' : 'فیلم',
      mediaType: isSeries ? 'series' : 'movie',
    });
  }
  return items;
}

function buildLocalHomeFeed() {
  const posterUrl = (raw) => /^https?:\/\//i.test(raw || '') ? raw : (raw ? `https://${raw}` : '');
  const makeItem = (entry, type) => ({
    id: `${type}:${entry.s}`,
    title: entry.n,
    url: `persianhive:${type}:${entry.s}`,
    poster: posterUrl(entry.p),
    type: type === 'series' ? 'سریال' : 'فیلم',
    mediaType: type,
    provider: 'persianhive',
    providerName: PROVIDERS.persianhive.name,
    vpnRequired: false,
    ...(type === 'series' ? { meta: `${(entry.e || []).length} قسمت` } : {}),
  });
  const movies = (persianhiveIndex.movies || []).slice(0, 12).map((entry) => makeItem(entry, 'movie'));
  const series = (persianhiveIndex.series || []).slice(0, 12).map((entry) => makeItem(entry, 'series'));
  const rows = [
    { id: 'quick-movies', title: 'فیلم‌های ایرانی تماشایی', provider: 'persianhive', vpnRequired: false, items: movies },
    { id: 'quick-series', title: 'سریال‌های ایرانی پربازدید', provider: 'persianhive', vpnRequired: false, items: series },
  ].filter((row) => row.items.length);
  const hero = [...movies, ...series].find((item) => item.poster) || movies[0] || series[0] || null;
  return { hero, rows, updatedAt: 0 };
}

async function buildHomeFeed(force = false) {
  const network = await detectNetwork(false);
  const cacheKey = `${network.isIran}`;
  if (!force && sessionCache.homeCache.data && sessionCache.homeCache.key === cacheKey && Date.now() < sessionCache.homeCache.expiresAt) {
    return sessionCache.homeCache.data;
  }

  const withProvider = (providerKey, items) => {
    const p = PROVIDERS[providerKey];
    return (items || []).map((it) => ({
      ...it,
      provider: providerKey,
      providerName: p.name,
      vpnRequired: p.vpnRequired,
    }));
  };

  // Feed updates are background work now; do not retry failed providers here.
  // A single failed source should not keep the entire refresh busy for seconds.
  const loads = {
    filmkio: homeLimit(() => PROVIDERS.filmkio.latest()),
    cartoonflixMovies: homeLimit(() => PROVIDERS.cartoonflix.search('', { perPage: 12 })),
    cartoonflixSeries: homeLimit(async () => {
      const base = 'https://cartoonflix.ir';
      const res = await httpFetch(`${base}/wp-json/wp/v2/posts?type_of_post=48&per_page=12&_fields=id,slug,title,excerpt,type_of_post,yoast_head_json.og_image`, {
        headers: { Accept: 'application/json', Referer: `${base}/` },
        timeoutMs: 8000,
      });
      if (!res.ok) return { items: [] };
      const list = JSON.parse(res.text);
      return { items: (Array.isArray(list) ? list : []).map((p) => ({
        id: String(p.id),
        title: stripTags(p.title?.rendered || ''),
        url: `${base}/?p=${p.id}`,
        poster: p.yoast_head_json?.og_image?.[0]?.url || '',
        type: 'سریال',
        mediaType: 'series',
      })) };
    }),
    film2movie: homeLimit(() => PROVIDERS.film2movie.search('', { perPage: 18 })),
    hexdl: homeLimit(() => PROVIDERS.hexdl.latest()),
    farsihub: homeLimit(() => PROVIDERS.farsihub.search('', { perPage: 12 })),
    dornatv1: homeLimit(async () => {
      const res = await httpFetch('https://dornatv1.top/', { timeoutMs: 8000 });
      if (!res.ok) return { items: [] };
      return { items: parseDornaHome(res.text) };
    }),
    f2mb: homeLimit(async () => {
      const res = await httpFetch('https://www.f2mb.top/', { timeoutMs: 8000 });
      if (!res.ok) return { items: [] };
      return { items: parseF2mbHome(res.text) };
    }),
    farsiplex: homeLimit(async () => {
      const res = await httpFetch('https://farsiplex.com/movie/', { headers: { Referer: 'https://farsiplex.com/' }, timeoutMs: 8000 });
      if (!res.ok) return { items: [] };
      if (/دسترسی محدود|Just a moment/i.test(res.text)) return { items: [] };
      return { items: parseFarsiplexList(res.text) };
    }),
  };

  const keys = Object.keys(loads);
  const settled = await Promise.allSettled(keys.map((k) => loads[k]));
  const results = {};
  keys.forEach((k, i) => { results[k] = settled[i]; });

  const rows = [];
  const filmkioRes = results.filmkio;
  if (filmkioRes.status === 'fulfilled') {
    if (filmkioRes.value.movies?.length) {
      rows.push({
        id: 'top-movies', title: 'فیلم‌های برتر امروز',
        provider: 'filmkio', vpnRequired: true,
        items: withProvider('filmkio', filmkioRes.value.movies),
      });
    }
    if (filmkioRes.value.series?.length) {
      rows.push({
        id: 'updated-series', title: 'سریال‌های به‌روزشده',
        provider: 'filmkio', vpnRequired: true,
        items: withProvider('filmkio', filmkioRes.value.series),
      });
    }
  }

  if (results.film2movie.status === 'fulfilled' && results.film2movie.value.items?.length) {
    rows.push({
      id: 'new-movies', title: 'تازه‌های سینما',
      provider: 'film2movie', vpnRequired: false,
      items: withProvider('film2movie', results.film2movie.value.items),
    });
  }

  if (results.hexdl.status === 'fulfilled' && results.hexdl.value.items?.length) {
    rows.push({
      id: 'trending-hex', title: 'پرطرفدارهای هفته',
      provider: 'hexdl', vpnRequired: false,
      items: withProvider('hexdl', results.hexdl.value.items),
    });
  }

  if (results.cartoonflixMovies.status === 'fulfilled' && results.cartoonflixMovies.value.items?.length) {
    rows.push({
      id: 'animation-movies', title: 'انیمیشن‌های دوبله فارسی',
      provider: 'cartoonflix', vpnRequired: false,
      items: withProvider('cartoonflix', results.cartoonflixMovies.value.items),
    });
  }

  if (results.cartoonflixSeries.status === 'fulfilled' && results.cartoonflixSeries.value.items?.length) {
    rows.push({
      id: 'animation-series', title: 'سریال‌های انیمیشنی',
      provider: 'cartoonflix', vpnRequired: false,
      items: withProvider('cartoonflix', results.cartoonflixSeries.value.items),
    });
  }

  if (results.dornatv1.status === 'fulfilled' && results.dornatv1.value.items?.length) {
    rows.push({
      id: 'new-dorna', title: 'جدیدترین فیلم و سریال‌های دوبله',
      provider: 'dornatv1', vpnRequired: false,
      items: withProvider('dornatv1', results.dornatv1.value.items),
    });
  }

  if (results.f2mb.status === 'fulfilled' && results.f2mb.value.items?.length) {
    rows.push({
      id: 'new-f2m', title: 'تازه‌های دوبله و زیرنویس',
      provider: 'f2mb', vpnRequired: false,
      items: withProvider('f2mb', results.f2mb.value.items),
    });
  }

  if (results.farsiplex.status === 'fulfilled' && results.farsiplex.value.items?.length) {
    rows.push({
      id: 'popular-farsiplex', title: 'پیشنهادهای ایرانی',
      provider: 'farsiplex', vpnRequired: false,
      items: withProvider('farsiplex', results.farsiplex.value.items),
    });
  }

  if (results.farsihub.status === 'fulfilled' && results.farsihub.value.items?.length) {
    rows.push({
      id: 'iranian-new', title: 'تازه‌های ایرانی',
      provider: 'farsihub', vpnRequired: true,
      items: withProvider('farsihub', results.farsihub.value.items),
    });
  }

  // Archive rows from the local PersianHive index.
  const phSeries = (persianhiveIndex.series || []).slice(0, 18).map((s) => ({
    id: `series:${s.s}`,
    title: s.n,
    url: `persianhive:series:${s.s}`,
    poster: s.p ? `https://${s.p.replace(/^https?:\/\//i, '')}` : '',
    type: 'سریال', mediaType: 'series',
    meta: `${(s.e || []).length} قسمت`,
  }));
  const phMovies = (persianhiveIndex.movies || []).slice(0, 18).map((m) => ({
    id: `movie:${m.s}`,
    title: m.n,
    url: `persianhive:movie:${m.s}`,
    poster: m.p ? `https://${m.p.replace(/^https?:\/\//i, '')}` : '',
    type: 'فیلم', mediaType: 'movie',
  }));
  const phSeriesTail = (persianhiveIndex.series || []).slice(18, 36).map((s) => ({
    id: `series:${s.s}`,
    title: s.n,
    url: `persianhive:series:${s.s}`,
    poster: s.p ? `https://${s.p.replace(/^https?:\/\//i, '')}` : '',
    type: 'سریال', mediaType: 'series',
    meta: `${(s.e || []).length} قسمت`,
  }));
  const phMoviesTail = (persianhiveIndex.movies || []).slice(18, 36).map((m) => ({
    id: `movie:${m.s}`,
    title: m.n,
    url: `persianhive:movie:${m.s}`,
    poster: m.p ? `https://${m.p.replace(/^https?:\/\//i, '')}` : '',
    type: 'فیلم', mediaType: 'movie',
  }));

  if (phMovies.length) {
    rows.push({
      id: 'iranian-movies-archive', title: 'فیلم‌های ایرانی تماشایی',
      provider: 'persianhive', vpnRequired: false,
      items: withProvider('persianhive', phMovies),
    });
  }
  if (phSeries.length) {
    rows.push({
      id: 'persian-series', title: 'سریال‌های ایرانی پربازدید',
      provider: 'persianhive', vpnRequired: false,
      items: withProvider('persianhive', phSeries),
    });
  }
  if (phMoviesTail.length) {
    rows.push({
      id: 'archive-movies-more', title: 'بیشتر برای تماشا',
      provider: 'persianhive', vpnRequired: false,
      items: withProvider('persianhive', phMoviesTail),
    });
  }
  if (phSeriesTail.length) {
    rows.push({
      id: 'archive-series-more', title: 'سریال‌هایی که نباید از دست بدهید',
      provider: 'persianhive', vpnRequired: false,
      items: withProvider('persianhive', phSeriesTail),
    });
  }

  // Filter rows by current network, keep only usable rows with content.
  const usableRows = rows
    .filter((row) => (network.isIran === null ? true : row.vpnRequired !== network.isIran) && row.items.length > 0)
    .map((row) => ({ ...row, items: row.items.slice(0, 24) }));

  // Always keep a useful local fallback if all remote sources are unavailable.
  if (!usableRows.length) usableRows.push(...buildLocalHomeFeed().rows);

  // Hero rotates on refresh so it follows the current connection state.
  const heroPool = usableRows.flatMap((r) => r.items).filter((i) => i.poster && i.provider !== 'persianhive');
  const hero = heroPool.length ? heroPool[Math.floor(Math.random() * Math.min(heroPool.length, 8))] : (usableRows[0]?.items?.[0] || null);

  const updatedAt = Date.now();
  const payload = { hero, rows: usableRows, updatedAt };
  sessionCache.homeCache = {
    data: payload,
    key: cacheKey,
    updatedAt,
    expiresAt: updatedAt + 3 * 60 * 1000,
  };
  return payload;
}

function startHomeFeedRefresh(force = false) {
  if (homeRefreshPromise) return homeRefreshPromise;
  if (!force && Date.now() < nextHomeRefreshAt) return null;

  nextHomeRefreshAt = Date.now() + 30 * 1000;
  const refresh = buildHomeFeed(force);
  homeRefreshPromise = refresh;
  refresh
    .catch((err) => {
      if (sessionCache.homeCache.data) sessionCache.homeCache.expiresAt = Date.now() + 30 * 1000;
      nextHomeRefreshAt = Date.now() + 30 * 1000;
      console.warn(`Home feed refresh failed: ${err?.message || err}`);
    })
    .finally(() => {
      if (homeRefreshPromise === refresh) homeRefreshPromise = null;
    });
  return refresh;
}

function getHomeFeedSnapshot(force = false) {
  if (!sessionCache.homeCache.data) {
    sessionCache.homeCache = {
      data: buildLocalHomeFeed(),
      key: 'local',
      updatedAt: 0,
      expiresAt: 0,
    };
  }

  if (force) {
    nextHomeRefreshAt = 0;
    startHomeFeedRefresh(true);
  } else if (Date.now() >= sessionCache.homeCache.expiresAt) {
    startHomeFeedRefresh(false);
  }

  return {
    feed: sessionCache.homeCache.data,
    refreshing: Boolean(homeRefreshPromise),
  };
}

function sendJson(res, status, data) {
  const json = Buffer.from(JSON.stringify(data));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  let body = json;
  const acceptsGzip = /(?:^|,)\s*gzip\b/i.test(res.req?.headers?.['accept-encoding'] || '');
  if (acceptsGzip && json.length >= 1024) {
    body = gzipSync(json, { level: 5 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendStaticAsset(req, res, data, contentType, cacheControl, modifiedAt = Date.now()) {
  const etag = `W/"${data.length.toString(16)}-${Math.trunc(modifiedAt).toString(16)}"`;
  const compressible = data.length >= 1024 && /(?:javascript|css|html|json)/i.test(contentType);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  let body = data;
  const acceptsGzip = /(?:^|,)\s*gzip\b/i.test(req.headers['accept-encoding'] || '');
  if (acceptsGzip && compressible) {
    body = gzipSync(data, { level: 5 });
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(200, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);

  if (reqUrl.pathname === '/api/network' && req.method === 'GET') {
    const refresh = reqUrl.searchParams.get('refresh') === '1';
    const data = await detectNetwork(refresh);
    return sendJson(res, 200, data);
  }

  if (reqUrl.pathname === '/api/providers' && req.method === 'GET') {
    const network = await detectNetwork(false);
    // Iran IP → sites that are open from Iran are usable; non-Iran IP →
    // sites that need a VPN tunnel are usable. Unknown → show everything.
    const list = Object.entries(PROVIDERS).map(([key, p]) => {
      const usable = network.isIran === null ? true : network.isIran ? !p.vpnRequired : p.vpnRequired;
      return {
        key,
        name: p.name,
        domain: p.domain,
        vpnRequired: p.vpnRequired,
        group: p.vpnRequired ? 'filtered' : 'direct',
        usable,
        note: p.note,
      };
    });
    return sendJson(res, 200, { providers: list, network });
  }

  if (reqUrl.pathname === '/api/home' && req.method === 'GET') {
    const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
    const { feed, refreshing } = getHomeFeedSnapshot(forceRefresh);
    return sendJson(res, 200, {
      ok: true,
      network: sessionCache.network.data || null,
      hero: feed.hero,
      rows: feed.rows,
      updatedAt: feed.updatedAt || 0,
      refreshing,
    });
  }

  if (reqUrl.pathname === '/api/search' && req.method === 'GET') {
    const key = reqUrl.searchParams.get('provider') || '';
    const q = (reqUrl.searchParams.get('q') || '').trim();
    const provider = PROVIDERS[key];
    if (!provider) return sendJson(res, 404, { error: `Unknown provider: ${key}` });
    if (!q) return sendJson(res, 400, { error: 'Query q is required' });

    const started = Date.now();
    try {
      const data = await withTransientRetry(() => searchLimit(() => provider.search(q)));
      return sendJson(res, 200, {
        ok: true,
        provider: key,
        vpnRequired: provider.vpnRequired,
        ms: Date.now() - started,
        items: data.items || [],
      });
    } catch (err) {
      return sendJson(res, 200, {
        ok: false,
        provider: key,
        vpnRequired: provider.vpnRequired,
        ms: Date.now() - started,
        error: err?.message || String(err),
        items: [],
      });
    }
  }

  if (reqUrl.pathname === '/api/details' && req.method === 'GET') {
    const key = reqUrl.searchParams.get('provider') || '';
    const targetUrl = reqUrl.searchParams.get('url') || '';
    const provider = PROVIDERS[key];
    if (!provider) return sendJson(res, 404, { error: `Unknown provider: ${key}` });
    if (!targetUrl) return sendJson(res, 400, { error: 'url is required' });

    const started = Date.now();
    try {
      const data = await detailLimit(() => provider.details({ url: targetUrl }));
      return sendJson(res, 200, {
        ok: true,
        provider: key,
        ms: Date.now() - started,
        meta: data.meta || {},
        links: data.links || [],
        seasons: data.seasons || [],
      });
    } catch (err) {
      return sendJson(res, 200, {
        ok: false,
        provider: key,
        ms: Date.now() - started,
        error: err?.message || String(err),
        meta: {},
        links: [],
        seasons: [],
      });
    }
  }

  if (reqUrl.pathname === '/api/img' && req.method === 'GET') {
    const imgUrl = reqUrl.searchParams.get('url') || '';
    const imgTitle = reqUrl.searchParams.get('title') || '';

    const sendPlaceholder = () => {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(posterPlaceholderSvg(imgTitle));
    };

    if (!imgUrl) return sendPlaceholder();
    if (!/^https?:\/\//i.test(imgUrl)) {
      res.writeHead(400, { 'Cache-Control': 'no-store' });
      return res.end('Invalid poster URL');
    }

    try {
      const result = await loadPoster(imgUrl);
      if (!result) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('Poster unavailable');
      }
      res.writeHead(200, {
        'Content-Type': result.contentType,
        'Cache-Control': 'public, max-age=604800, stale-while-revalidate=2592000',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(result.buffer);
    } catch {
      res.writeHead(502, { 'Cache-Control': 'no-store' });
      return res.end('Poster proxy failed');
    }
  }

  if (reqUrl.pathname === '/api/stream' && (req.method === 'GET' || req.method === 'HEAD')) {
    const target = reqUrl.searchParams.get('url') || '';
    const customRef = reqUrl.searchParams.get('ref') || '';
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400);
      return res.end('Invalid stream url');
    }
    try {
      const parsed = new URL(target);
      const ref = customRef || (parsed.hostname.endsWith('persianhive.stream') ? 'https://persianhive.com/' : `${parsed.origin}/`);
      const fwdHeaders = {
        'User-Agent': UA,
        Referer: ref,
        Accept: 'video/MP2T,video/mp4,application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.9',
      };
      try {
        const refOrigin = new URL(ref).origin;
        if (refOrigin && refOrigin !== 'null') fwdHeaders.Origin = refOrigin;
      } catch {}
      if (req.headers.range) fwdHeaders.Range = req.headers.range;
      if (req.headers['if-range']) fwdHeaders['If-Range'] = req.headers['if-range'];

      // Bound only the wait for upstream headers. Keep the signal alive no longer
      // than that phase so a valid long-running MP4 body is not cut off at 25s.
      const upstreamController = new AbortController();
      const upstreamTimeout = setTimeout(() => upstreamController.abort(), 25000);
      let upstream;
      try {
        upstream = await fetch(target, {
          method: req.method,
          headers: fwdHeaders,
          redirect: 'follow',
          signal: upstreamController.signal,
        });
      } finally {
        clearTimeout(upstreamTimeout);
      }

      const ct = upstream.headers.get('content-type') || '';
      const isM3u8 = /\.m3u8(\?|$)/i.test(target) || ct.includes('mpegurl') || ct.includes('m3u8');

      if (isM3u8 && req.method === 'GET' && upstream.ok) {
        const text = await upstream.text();
        const baseForRel = upstream.url || target;
        const rewritten = text
          .split(/\r?\n/)
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            if (trimmed.startsWith('#')) {
              return line.replace(/URI="([^"]+)"/g, (_, uri) => {
                const abs = absUrl(baseForRel, uri);
                return `URI="/api/stream?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(ref)}"`;
              });
            }
            const abs = absUrl(baseForRel, trimmed);
            return `/api/stream?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(ref)}`;
          })
          .join('\n');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple-mpegurl; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        return res.end(rewritten);
      }

      const outHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': ct || 'application/octet-stream',
      };
      for (const h of ['content-length', 'content-range', 'accept-ranges']) {
        const v = upstream.headers.get(h);
        if (v) outHeaders[h] = v;
      }
      res.writeHead(upstream.status, outHeaders);
      if (req.method === 'HEAD' || !upstream.body) return res.end();

      const { Readable } = await import('node:stream');
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      return nodeStream.pipe(res);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`Stream proxy error: ${err?.message || err}`);
    }
  }

  // Static files served from ./template/
  let relPath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(TEMPLATE_DIR, safePath);
  if (!fullPath.startsWith(TEMPLATE_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const stat = await fs.stat(fullPath);
    if (stat.isFile()) {
      const ext = path.extname(fullPath).toLowerCase();
      const data = await fs.readFile(fullPath);
      const cacheControl = ['.html', '.css', '.js', '.mjs'].includes(ext) ? 'no-cache' : 'public, max-age=3600';
      return sendStaticAsset(req, res, data, MIME_TYPES[ext] || 'application/octet-stream', cacheControl, stat.mtimeMs);
    }
  } catch {}

  // SPA fallback to template/index.html
  try {
    const indexPath = path.join(TEMPLATE_DIR, 'index.html');
    const [html, stat] = await Promise.all([fs.readFile(indexPath), fs.stat(indexPath)]);
    return sendStaticAsset(req, res, html, MIME_TYPES['.html'], 'no-cache', stat.mtimeMs);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`Template missing: ${err.message}`);
  }
});

const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  process.stdout.write(`http://127.0.0.1:${PORT}\n`);
});
