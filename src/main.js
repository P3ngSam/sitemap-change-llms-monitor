import { Actor } from 'apify';
import { crawlSiteSnapshot, diffSiteSnapshot, isBlockedHost, normalizeSiteUrl } from './sitemap.js';

const CHARGE_EVENT = 'site-monitored';

function sanitizeKey(hostname) {
  return `site-${String(hostname || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 180)}`;
}

function sanitizeStoreName(name) {
  return String(name || 'sitemap-change-monitor-state')
    .trim()
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'sitemap-change-monitor-state';
}

async function runWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx], idx);
    }
  }));
  return out;
}

await Actor.init();

const input = (await Actor.getInput()) || {};
const rawSites = Array.isArray(input.sites) && input.sites.length
  ? input.sites
  : ['https://localstatement.p3ngsam.com', 'https://linear.app'];

const outputMode = ['site-diff', 'changed-urls', 'all-urls'].includes(input.outputMode)
  ? input.outputMode
  : 'site-diff';
const onlyEmitChanges = Boolean(input.onlyEmitChanges);
const checkLlmsTxt = input.checkLlmsTxt !== false;
const allowHtmlFallback = input.allowHtmlFallback !== false;
const dryRun = Boolean(input.dryRun);
const maxSitemapsPerSite = Math.min(Math.max(Number(input.maxSitemapsPerSite || 25), 1), 100);
const maxUrlsPerSite = Math.min(Math.max(Number(input.maxUrlsPerSite || 5000), 10), 25_000);
const includePattern = input.includePattern ? String(input.includePattern) : '';
const excludePattern = input.excludePattern ? String(input.excludePattern) : '';
const timeoutMs = Math.min(Math.max(Number(input.requestTimeoutSecs || 15) * 1000, 3000), 45_000);
const concurrency = Math.min(Math.max(Number(input.concurrency || 3), 1), 6);
const maxSampleUrls = Math.min(Math.max(Number(input.maxDiffUrlsInSummary || 100), 10), 1000);
const stateStoreName = sanitizeStoreName(input.stateStoreName || 'sitemap-change-monitor-state');
const webhookUrl = input.webhookUrl ? String(input.webhookUrl).trim() : '';

const kv = await Actor.openKeyValueStore(stateStoreName);

const sites = [];
const seenOrigins = new Set();
const errors = [];

for (const raw of rawSites) {
  const norm = normalizeSiteUrl(raw);
  if (!norm) continue;
  if (norm.error) { errors.push({ site: String(raw), error: norm.error }); continue; }
  if (isBlockedHost(norm.hostname)) { errors.push({ site: String(raw), error: `Blocked host: ${norm.hostname}` }); continue; }
  if (seenOrigins.has(norm.origin)) continue;
  seenOrigins.add(norm.origin);
  sites.push(norm);
}

let sitesOk = 0;
let sitesFailed = 0;
let sitesChanged = 0;
let totalUrlsTracked = 0;
let totalAdded = 0;
let totalRemoved = 0;
let totalModified = 0;
let totalRowsPushed = 0;
let totalCharged = 0;
let budgetExhausted = false;
const changedEvents = [];
const perSite = [];

await runWithConcurrency(sites, concurrency, async (site) => {
  if (budgetExhausted) return;
  const key = sanitizeKey(site.hostname);
  try {
    const prev = await kv.getValue(key);
    const curr = await crawlSiteSnapshot(site, {
      maxSitemapsPerSite,
      maxUrlsPerSite,
      includePattern,
      excludePattern,
      checkLlmsTxt,
      allowHtmlFallback,
      timeoutMs,
    });

    if (curr.source === 'none' && !curr.robotsFound && !curr.llmsFound && !curr.llmsFullFound) {
      sitesFailed++;
      const msg = curr.warnings.join('; ') || 'No sitemap, robots.txt, llms.txt, or homepage links discovered';
      errors.push({ site: site.origin, error: msg });
      perSite.push({ site: site.origin, status: 'error', error: msg });
      return;
    }

    sitesOk++;
    totalUrlsTracked += curr.totalUrls;
    const diff = diffSiteSnapshot(prev, curr);
    if (diff.hasChanges) sitesChanged++;
    totalAdded += diff.addedUrls.length;
    totalRemoved += diff.removedUrls.length;
    totalModified += diff.modifiedUrls.length;

    const siteReport = {
      site: site.origin,
      source: curr.source,
      usedHtmlFallback: curr.usedHtmlFallback,
      sitemapsCount: curr.sitemapsFound.length,
      sitemapsFound: curr.sitemapsFound.slice(0, 20),
      robotsFound: curr.robotsFound,
      robotsChanged: diff.robotsChanged,
      llmsFound: curr.llmsFound,
      llmsChanged: diff.llmsChanged,
      llmsFullFound: curr.llmsFullFound,
      llmsFullChanged: diff.llmsFullChanged,
      totalUrls: curr.totalUrls,
      isFirstRun: diff.isFirstRun,
      hasChanges: diff.hasChanges,
      addedCount: diff.addedUrls.length,
      removedCount: diff.removedUrls.length,
      modifiedCount: diff.modifiedUrls.length,
      addedUrls: diff.addedUrls.slice(0, maxSampleUrls),
      removedUrls: diff.removedUrls.slice(0, maxSampleUrls),
      modifiedUrls: diff.modifiedUrls.slice(0, maxSampleUrls),
      warnings: curr.warnings,
      checkedAt: curr.checkedAt,
    };

    if (outputMode === 'site-diff') {
      if (!onlyEmitChanges || diff.hasChanges) {
        await Actor.pushData(siteReport);
        totalRowsPushed++;
      }
    } else if (outputMode === 'changed-urls') {
      const changeRows = [
        ...diff.addedUrls.map((u) => ({ site: site.origin, changeType: 'added', loc: u.loc, lastmod: u.lastmod, prevLastmod: null, checkedAt: curr.checkedAt })),
        ...diff.removedUrls.map((u) => ({ site: site.origin, changeType: 'removed', loc: u.loc, lastmod: u.lastmod, prevLastmod: null, checkedAt: curr.checkedAt })),
        ...diff.modifiedUrls.map((u) => ({ site: site.origin, changeType: 'modified', loc: u.loc, lastmod: u.lastmod, prevLastmod: u.prevLastmod, checkedAt: curr.checkedAt })),
      ];
      if (diff.robotsChanged) changeRows.push({ site: site.origin, changeType: 'robots_changed', loc: `${site.origin}/robots.txt`, lastmod: null, prevLastmod: null, checkedAt: curr.checkedAt });
      if (diff.llmsChanged) changeRows.push({ site: site.origin, changeType: 'llms_changed', loc: `${site.origin}/llms.txt`, lastmod: null, prevLastmod: null, checkedAt: curr.checkedAt });
      if (diff.llmsFullChanged) changeRows.push({ site: site.origin, changeType: 'llms_full_changed', loc: `${site.origin}/llms-full.txt`, lastmod: null, prevLastmod: null, checkedAt: curr.checkedAt });
      for (const row of changeRows) {
        await Actor.pushData(row);
        totalRowsPushed++;
      }
    } else if (outputMode === 'all-urls') {
      const allRows = Object.entries(curr.urls).map(([loc, mod]) => ({
        site: site.origin,
        source: curr.source,
        loc,
        lastmod: mod || null,
        isNew: Boolean(diff.isFirstRun || !(prev?.urls && (loc in prev.urls))),
        checkedAt: curr.checkedAt,
      }));
      if (allRows.length > 0) {
        await Actor.pushData(allRows);
        totalRowsPushed += allRows.length;
      }
    }

    if (diff.hasChanges) changedEvents.push(siteReport);

    if (!dryRun) {
      await kv.setValue(key, curr);
    }

    // Charge ONLY per successfully monitored site ($0 on failed / unreachable sites).
    if (!dryRun && typeof Actor.charge === 'function') {
      try {
        const chargeRes = await Actor.charge({ eventName: CHARGE_EVENT, count: 1 });
        if (chargeRes?.eventChargeLimitReached) budgetExhausted = true;
        totalCharged += Number(chargeRes?.chargedCount ?? 0);
      } catch (err) {
        if (/limit|budget|balance/i.test(String(err?.message || err))) budgetExhausted = true;
      }
    }

    perSite.push({
      site: site.origin,
      status: 'ok',
      source: curr.source,
      totalUrls: curr.totalUrls,
      isFirstRun: diff.isFirstRun,
      hasChanges: diff.hasChanges,
      added: diff.addedUrls.length,
      removed: diff.removedUrls.length,
      modified: diff.modifiedUrls.length,
    });
  } catch (err) {
    sitesFailed++;
    const msg = String(err?.message || err);
    errors.push({ site: site.origin, error: msg });
    perSite.push({ site: site.origin, status: 'error', error: msg });
    console.warn(`[WARN] ${site.origin}: ${msg}`);
  }
});

let webhookStatus = null;
if (webhookUrl && !dryRun && changedEvents.length > 0) {
  try {
    const wh = new URL(webhookUrl);
    if (!['https:', 'http:'].includes(wh.protocol) || isBlockedHost(wh.hostname)) {
      throw new Error('Invalid or blocked webhook URL host');
    }
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'sitemap.changes_detected',
        sitesChanged: changedEvents.length,
        timestamp: new Date().toISOString(),
        changes: changedEvents.slice(0, 20),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    webhookStatus = { ok: resp.ok, status: resp.status };
  } catch (err) {
    webhookStatus = { ok: false, error: String(err?.message || err) };
  }
}

const summary = {
  sitesRequested: sites.length,
  sitesOk,
  sitesFailed,
  sitesChanged,
  totalUrlsTracked,
  totalAdded,
  totalRemoved,
  totalModified,
  totalRowsPushed,
  totalCharged,
  outputMode,
  dryRun,
  budgetExhausted,
  webhookStatus,
  errors,
  perSite,
  finishedAt: new Date().toISOString(),
};

await Actor.setValue('OUTPUT', summary);
console.log(JSON.stringify({
  sitesOk,
  sitesFailed,
  sitesChanged,
  totalUrlsTracked,
  totalAdded,
  totalRemoved,
  totalModified,
  totalRowsPushed,
  totalCharged,
  errorsCount: errors.length,
}));

await Actor.exit();
