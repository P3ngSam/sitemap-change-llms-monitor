import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  crawlSiteSnapshot,
  diffSiteSnapshot,
  extractRobotsSitemaps,
  extractSameOriginLinks,
  filterUrls,
  normalizeSiteUrl,
  parseSitemapXml,
} from '../src/sitemap.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

await test('parses robots.txt Sitemap directives', () => {
  const rb = 'User-agent: *\nAllow: /\nSitemap: https://a.com/s1.xml\nsitemap: https://a.com/s2.xml.gz\n';
  assert.deepEqual(extractRobotsSitemaps(rb), ['https://a.com/s1.xml', 'https://a.com/s2.xml.gz']);
});

await test('parses sitemapindex, namespaced urlset, CDATA, and plain text', () => {
  const idx = '<sitemapindex><sitemap><loc>https://a.com/child1.xml</loc></sitemap></sitemapindex>';
  assert.deepEqual(parseSitemapXml(idx).sitemaps, ['https://a.com/child1.xml']);

  const us = '<ns:urlset><ns:url><ns:loc><![CDATA[https://a.com/p?x=1&amp;y=2]]></ns:loc><ns:lastmod>2026-12-01</ns:lastmod></ns:url></ns:urlset>';
  const p = parseSitemapXml(us);
  assert.equal(p.urls.length, 1);
  assert.equal(p.urls[0].loc, 'https://a.com/p?x=1&y=2');
  assert.equal(p.urls[0].lastmod, '2026-12-01');

  const gz = zlib.gunzipSync(zlib.gzipSync(Buffer.from(us, 'utf8'))).toString('utf8');
  assert.equal(parseSitemapXml(gz).urls.length, 1);

  assert.equal(parseSitemapXml('https://a.com/1\nhttps://a.com/2').urls.length, 2);
});

await test('extracts same-origin links and filters URLs by regex', () => {
  const links = extractSameOriginLinks('<a href="/pricing">P</a><a href="https://evil.com/x">X</a><a href="/blog/a#top">B</a>', 'https://a.com');
  assert.deepEqual(links.map((l) => l.loc).sort(), ['https://a.com/blog/a', 'https://a.com/pricing']);
  assert.equal(filterUrls(links, '/pricing', '').length, 1);
  assert.equal(filterUrls(links, '', '/blog/').length, 1);
});

await test('diffs added, removed, modified URLs, robots.txt, and llms.txt accurately', () => {
  const prev = {
    robotsHash: 'r1',
    llmsHash: 'l1',
    llmsFullHash: null,
    urls: { 'https://a.com/': '2026-01-01', 'https://a.com/old': '2026-01-01', 'https://a.com/mod': '2026-01-01' },
  };
  const curr = {
    robotsHash: 'r2',
    llmsHash: 'l1',
    llmsFullHash: 'lf1',
    urls: { 'https://a.com/': '2026-01-01', 'https://a.com/new': '2026-02-01', 'https://a.com/mod': '2026-02-01' },
  };
  const d = diffSiteSnapshot(prev, curr);
  assert.equal(d.hasChanges, true);
  assert.equal(d.isFirstRun, false);
  assert.equal(d.robotsChanged, true);
  assert.equal(d.llmsChanged, false);
  assert.equal(d.llmsFullChanged, true);
  assert.deepEqual(d.addedUrls.map((u) => u.loc), ['https://a.com/new']);
  assert.deepEqual(d.removedUrls.map((u) => u.loc), ['https://a.com/old']);
  assert.deepEqual(d.modifiedUrls.map((u) => u.loc), ['https://a.com/mod']);

  const first = diffSiteSnapshot(null, curr);
  assert.equal(first.isFirstRun, true);
  assert.equal(first.hasChanges, false);

  const same = diffSiteSnapshot(curr, curr);
  assert.equal(same.hasChanges, false);
});

if (process.env.SKIP_LIVE !== '1') {
  for (const url of ['https://localstatement.p3ngsam.com', 'https://linear.app']) {
    await test(`LIVE crawl: ${url}`, async () => {
      const site = normalizeSiteUrl(url);
      const snap = await crawlSiteSnapshot(site, { maxSitemapsPerSite: 5, maxUrlsPerSite: 200 });
      assert.ok(snap.totalUrls > 0, `Expected >0 URLs for ${url}`);
      console.log(`   -> ${site.origin}: source=${snap.source} sitemaps=${snap.sitemapsFound.length} urls=${snap.totalUrls} robots=${snap.robotsFound} llms=${snap.llmsFound}`);
    });
  }
}

console.log(`\nALL ${passed} TESTS PASSED!`);
