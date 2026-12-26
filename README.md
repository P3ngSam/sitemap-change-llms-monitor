# Sitemap, robots.txt & llms.txt Change Monitor (Delta + Webhook)

Track competitor page launches, deleted pages, `lastmod` updates, `/robots.txt` edits, and `/llms.txt` / `/llms-full.txt` changes across scheduled runs — **zero browsers, zero proxies, zero extra dependencies**.

## Why Teams Replace Basic Sitemap Extractors With This Actor

1. **Never Breaks Silently on Missing Sitemaps** — Discovers sitemaps from `robots.txt` (`Sitemap:`), tries `/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`, `/sitemap-index.xml`, supports gzipped `.xml.gz` & recursive sitemap indexes, and optionally falls back to same-origin homepage `<a>` links.
2. **True Persistent Diffing (`addedUrls`, `removedUrls`, `modifiedUrls`)** — Stores snapshots inside a named Apify Key-Value Store (`stateStoreName`). Scheduled daily/weekly runs flag exact new pages, removed pages, and changed `lastmod` timestamps.
3. **Built-in AI-SEO Monitoring (`robots.txt`, `llms.txt`, `llms-full.txt`)** — Detects SHA-256 hash changes on `/robots.txt`, `/llms.txt`, and `/llms-full.txt` automatically.
4. **3 Clean Output Modes + Webhooks** — `site-diff` (compact summary per site), `changed-urls` (flat rows ideal for Clay/n8n/Slack), or `all-urls` (complete URL inventory). Optional `webhookUrl` fires only when `sitesChanged > 0`.
5. **Regex URL Filtering** — Filter to `/pricing|/blog|/changelog|/docs` via `includePattern` and exclude pagination noise via `excludePattern`.

## Example Input

```json
{
  "sites": [
    "https://localstatement.p3ngsam.com",
    "https://linear.app"
  ],
  "outputMode": "site-diff",
  "checkLlmsTxt": true,
  "allowHtmlFallback": true,
  "stateStoreName": "sitemap-change-monitor-state"
}
```
