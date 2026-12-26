/**
 * Pure Node.js sitemap, sitemap-index, gzip (.xml.gz), robots.txt, and llms.txt parser.
 * Zero extra dependencies (uses built-in node:zlib and node:crypto).
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; SitemapChangeMonitor/1.0)',
  Accept: 'application/xml, text/xml, text/plain, text/html, */*;q=0.8',
};

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function normalizeSiteUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s.startsWith('http://') || s.startsWith('https://') ? s : `https://${s}`);
    if (!['http:', 'https:'].includes(u.protocol)) return { error: `Unsupported protocol for "${s}"` };
    return { origin: u.origin, input: s, hostname: u.hostname.toLowerCase() };
  } catch {
    return { error: `Invalid URL "${s}"` };
  }
}

export function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h.endsWith('.local') ||
    h.startsWith('10.') ||
    h.startsWith('192.168.') ||
    h.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
  );
}

export async function fetchResource(url, { timeoutMs = 15_000, maxBytes = 8 * 1024 * 1024 } = {}) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol) || isBlockedHost(u.hostname)) {
    throw new Error(`Blocked or unsupported URL host: ${u.hostname}`);
  }
  const res = await fetch(url, {
    headers: DEFAULT_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    return { ok: false, status: res.status, contentType: res.headers.get('content-type') || '', text: '', finalUrl: res.url || url };
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return { ok: false, status: 413, contentType: res.headers.get('content-type') || '', text: '', finalUrl: res.url || url, error: `Response exceeded ${maxBytes} bytes` };
  }
  let buf = Buffer.from(ab);
  const ct = res.headers.get('content-type') || '';
  const looksGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (looksGzip || /\.xml\.gz(?:[?#]|$)/i.test(url)) {
    try {
      buf = zlib.gunzipSync(buf);
    } catch {
      // Not actually gzipped despite header/extension; keep raw bytes
    }
  }
  return { ok: true, status: res.status, contentType: ct, text: buf.toString('utf8'), finalUrl: res.url || url };
}

function unescapeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .trim();
}

export function extractRobotsSitemaps(robotsText) {
  const out = [];
  for (const line of String(robotsText || '').split(/\r?\n/)) {
    const m = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
    if (m) out.push(m[1].trim());
  }
  return Array.from(new Set(out));
}

/**
 * Parse XML sitemap or sitemap index safely with regex extraction (handles namespaces like <ns:url>).
 */
export function parseSitemapXml(xmlText) {
  const text = String(xmlText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return { type: 'empty', sitemaps: [], urls: [] };

  const isIndex = /<(?:\w+:)?sitemapindex\b/i.test(text);
  const isUrlSet = /<(?:\w+:)?urlset\b/i.test(text);

  if (isIndex) {
    const sitemaps = [];
    const re = /<(?:\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sitemap>/gi;
    let m;
    while ((m = re.exec(text))) {
      const locM = m[1].match(/<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i);
      if (locM) {
        const loc = unescapeXml(locM[1]);
        if (loc) sitemaps.push(loc);
      }
    }
    return { type: 'index', sitemaps: Array.from(new Set(sitemaps)), urls: [] };
  }

  if (isUrlSet || /<(?:\w+:)?url\b[^>]*>/i.test(text)) {
    const urls = [];
    const re = /<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/gi;
    let m;
    while ((m = re.exec(text))) {
      const block = m[1];
      const locM = block.match(/<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i);
      if (!locM) continue;
      const loc = unescapeXml(locM[1]);
      if (!loc) continue;
      const modM = block.match(/<(?:\w+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:\w+:)?lastmod>/i);
      urls.push({
        loc,
        lastmod: modM ? unescapeXml(modM[1]) : null,
      });
    }
    return { type: 'urlset', sitemaps: [], urls };
  }

  // Plain-text sitemap fallback (one URL per line)
  const plainLines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
  if (plainLines.length > 0) {
    return { type: 'text', sitemaps: [], urls: plainLines.map((loc) => ({ loc, lastmod: null })) };
  }

  return { type: 'unknown', sitemaps: [], urls: [] };
}

export function extractSameOriginLinks(html, origin) {
  const out = new Set();
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const href = unescapeXml(m[1] || m[2] || m[3] || '');
    if (!href || href.startsWith('#') || /^(?:mailto|tel|javascript|data):/i.test(href)) continue;
    try {
      const u = new URL(href, origin);
      if (u.origin === origin && ['http:', 'https:'].includes(u.protocol)) {
        u.hash = '';
        out.add(u.toString());
      }
    } catch {}
  }
  return Array.from(out).map((loc) => ({ loc, lastmod: null }));
}

export function filterUrls(urls, includePattern = '', excludePattern = '') {
  let inc = null;
  let exc = null;
  if (includePattern) {
    try { inc = new RegExp(includePattern, 'i'); } catch {}
  }
  if (excludePattern) {
    try { exc = new RegExp(excludePattern, 'i'); } catch {}
  }
  return urls.filter((u) => {
    if (inc && !inc.test(u.loc)) return false;
    if (exc && exc.test(u.loc)) return false;
    return true;
  });
}

export function diffSiteSnapshot(prev, curr) {
  const prevUrls = prev?.urls || {};
  const currUrls = curr?.urls || {};
  const addedUrls = [];
  const removedUrls = [];
  const modifiedUrls = [];

  for (const [loc, mod] of Object.entries(currUrls)) {
    if (!(loc in prevUrls)) {
      addedUrls.push({ loc, lastmod: mod || null });
    } else if (mod && prevUrls[loc] && mod !== prevUrls[loc]) {
      modifiedUrls.push({ loc, prevLastmod: prevUrls[loc], lastmod: mod });
    }
  }
  for (const [loc, mod] of Object.entries(prevUrls)) {
    if (!(loc in currUrls)) {
      removedUrls.push({ loc, lastmod: mod || null });
    }
  }

  const isFirstRun = !prev;
  const robotsChanged = Boolean(!isFirstRun && prev.robotsHash !== curr.robotsHash);
  const llmsChanged = Boolean(!isFirstRun && prev.llmsHash !== curr.llmsHash);
  const llmsFullChanged = Boolean(!isFirstRun && prev.llmsFullHash !== curr.llmsFullHash);
  const hasChanges = !isFirstRun && (
    addedUrls.length > 0 ||
    removedUrls.length > 0 ||
    modifiedUrls.length > 0 ||
    robotsChanged ||
    llmsChanged ||
    llmsFullChanged
  );

  return {
    isFirstRun,
    hasChanges,
    addedUrls,
    removedUrls,
    modifiedUrls,
    robotsChanged,
    llmsChanged,
    llmsFullChanged,
  };
}

export async function crawlSiteSnapshot(site, opts = {}) {
  const {
    maxSitemapsPerSite = 25,
    maxUrlsPerSite = 5000,
    includePattern = '',
    excludePattern = '',
    checkLlmsTxt = true,
    allowHtmlFallback = true,
    timeoutMs = 15_000,
  } = opts;

  const origin = site.origin;
  const warnings = [];
  let robotsFound = false;
  let robotsHash = null;
  let robotsSitemaps = [];

  try {
    const rb = await fetchResource(`${origin}/robots.txt`, { timeoutMs });
    if (rb.ok && rb.text.trim()) {
      robotsFound = true;
      robotsHash = sha256(rb.text.trim());
      robotsSitemaps = extractRobotsSitemaps(rb.text);
    }
  } catch (e) {
    warnings.push(`robots.txt: ${e.message}`);
  }

  let llmsFound = false;
  let llmsHash = null;
  let llmsFullFound = false;
  let llmsFullHash = null;
  if (checkLlmsTxt) {
    try {
      const l = await fetchResource(`${origin}/llms.txt`, { timeoutMs });
      if (l.ok && l.text.trim() && !/<!doctype html|<html/i.test(l.text.slice(0, 200))) {
        llmsFound = true;
        llmsHash = sha256(l.text.trim());
      }
    } catch {}
    try {
      const lf = await fetchResource(`${origin}/llms-full.txt`, { timeoutMs });
      if (lf.ok && lf.text.trim() && !/<!doctype html|<html/i.test(lf.text.slice(0, 200))) {
        llmsFullFound = true;
        llmsFullHash = sha256(lf.text.trim());
      }
    } catch {}
  }

  const candidateSitemaps = [
    ...robotsSitemaps,
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/wp-sitemap.xml`,
    `${origin}/sitemap-index.xml`,
  ];

  const queue = Array.from(new Set(candidateSitemaps));
  const visited = new Set();
  const discoveredSitemaps = [];
  const urlMap = new Map();
  let source = 'none';
  let sitemapsFetched = 0;

  while (queue.length > 0 && sitemapsFetched < maxSitemapsPerSite && urlMap.size < maxUrlsPerSite) {
    const smUrl = queue.shift();
    if (!smUrl || visited.has(smUrl)) continue;
    visited.add(smUrl);
    try {
      const res = await fetchResource(smUrl, { timeoutMs });
      if (!res.ok) continue;
      const parsed = parseSitemapXml(res.text);
      if (parsed.type === 'unknown' || parsed.type === 'empty') continue;
      sitemapsFetched++;
      discoveredSitemaps.push(smUrl);
      if (parsed.type === 'index') {
        for (const child of parsed.sitemaps) {
          if (!visited.has(child)) queue.push(child);
        }
      } else {
        source = 'sitemap';
        for (const item of parsed.urls) {
          if (urlMap.size >= maxUrlsPerSite) break;
          if (!urlMap.has(item.loc) || (!urlMap.get(item.loc) && item.lastmod)) {
            urlMap.set(item.loc, item.lastmod || null);
          }
        }
      }
    } catch (e) {
      warnings.push(`${smUrl}: ${e.message}`);
    }
  }

  let usedHtmlFallback = false;
  if (urlMap.size === 0 && allowHtmlFallback) {
    try {
      const home = await fetchResource(origin, { timeoutMs });
      if (home.ok && home.text) {
        const links = extractSameOriginLinks(home.text, origin);
        if (links.length > 0) {
          usedHtmlFallback = true;
          source = 'html_fallback';
          for (const item of links) {
            if (urlMap.size >= maxUrlsPerSite) break;
            urlMap.set(item.loc, null);
          }
        }
      }
    } catch (e) {
      warnings.push(`html_fallback: ${e.message}`);
    }
  }

  const allUrls = Array.from(urlMap.entries()).map(([loc, lastmod]) => ({ loc, lastmod }));
  const filtered = filterUrls(allUrls, includePattern, excludePattern);
  const urlsObj = {};
  for (const u of filtered) urlsObj[u.loc] = u.lastmod || '';

  return {
    origin,
    hostname: site.hostname,
    source,
    usedHtmlFallback,
    sitemapsFound: discoveredSitemaps,
    robotsFound,
    robotsHash,
    llmsFound,
    llmsHash,
    llmsFullFound,
    llmsFullHash,
    totalUrls: filtered.length,
    urls: urlsObj,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}
