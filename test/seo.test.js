import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
const read = p => readFileSync(p, 'utf8');
const pages = {
  '/': 'dist/index.html',
  '/solutions/': 'dist/solutions/index.html',
  '/intake/': 'dist/intake/index.html',
  '/board/': 'dist/board/index.html',
  '/deal/': 'dist/deal/index.html',
  '/contact-health/': 'dist/contact-health/index.html',
  '/receptionist/': 'dist/receptionist/index.html',
  '/voice-report/': 'dist/voice-report/index.html',
  '/booking/': 'dist/booking/index.html',
  '/missed-call/': 'dist/missed-call/index.html',
  '/privacy/': 'dist/privacy/index.html',
};
// Generated pages that are indexable only once they have content (an approved
// area or customer note). The sitemap lists them only while they are indexable.
const generated = { '/areas/': 'dist/areas/index.html', '/reviews/': 'dist/reviews/index.html' };
const isIndexable = html => !/<meta name="robots" content="[^"]*noindex/i.test(html);
const ld = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));

test('every public page has a unique title, description, canonical, social card and parseable structured data', () => {
  const titles = new Set(), descriptions = new Set();
  for (const [route, file] of Object.entries(pages)) {
    const html = read(file);
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
    assert(title && description, `${file} needs a title and a description`);
    assert(!titles.has(title) && !descriptions.has(description), `${file} duplicates another public page's title or description`);
    titles.add(title); descriptions.add(description);
    assert(html.includes(`<link rel="canonical" href="https://legacyai.space${route}"`), `${file} needs its canonical URL`);
    assert.match(html, /<meta name="robots" content="index/, `${file} should be indexable`);
    assert(html.includes('property="og:image" content="https://legacyai.space/og-solutions.jpg"'), `${file} needs the social card`);
    assert(html.includes(`property="og:url" content="https://legacyai.space${route}"`), `${file} needs og:url`);
    assert(ld(html).length >= 1, `${file} needs structured data`);
  }
});

test('the owner workspace stays out of search indexes while staying crawlable', () => {
  assert.match(read('dist/owner/index.html'), /<meta name="robots" content="noindex/);
  const vercel = JSON.parse(read('vercel.json'));
  const ownerHeaders = vercel.headers.find(h => h.source === '/owner/(.*)');
  assert(ownerHeaders && ownerHeaders.headers.some(h => h.key === 'X-Robots-Tag' && h.value.includes('noindex')), 'vercel.json must send X-Robots-Tag noindex for /owner/');
  const robots = read('dist/robots.txt');
  assert(!/Disallow: \/owner\//.test(robots), 'robots.txt must not block /owner/, or crawlers can never read its noindex directive');
  assert.match(robots, /Disallow: \/api\//);
  for (const bot of ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'Bingbot', 'Applebot', 'Amazonbot']) assert(robots.includes(`User-agent: ${bot}`), `robots.txt should name ${bot}`);
  assert.match(robots, /Sitemap: https:\/\/legacyai\.space\/sitemap\.xml/);
});

test('the sitemap lists exactly the indexable public pages and nothing noindexed', () => {
  const sitemap = read('dist/sitemap-pages.xml');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  // /blog/ is served by /api/blog (vercel.json rewrites), not a file. /areas/ and
  // /reviews/ are generated on every build but listed only while indexable.
  const shown = Object.entries(generated).filter(([, file]) => existsSync(file) && isIndexable(read(file))).map(([route]) => route);
  const routes = [...Object.keys(pages), ...shown, '/blog/'];
  assert.deepEqual(new Set(locs), new Set(routes.map(route => `https://legacyai.space${route}`)));
  for (const [route, file] of Object.entries({ ...pages, ...generated })) {
    if (existsSync(file) && !isIndexable(read(file))) assert(!locs.includes(`https://legacyai.space${route}`), `${route} is noindex and must not be in the sitemap`);
  }
});

test('the empty areas index is noindex until an area page exists', () => {
  const areas = JSON.parse(read('catalog/areas.json'));
  const html = read('dist/areas/index.html');
  assert.equal(isIndexable(html), areas.length > 0);
  assert(html.includes('<link rel="canonical" href="https://legacyai.space/areas/"'));
});

test('each tracked search has one page that targets it in its title, and titles and descriptions fit', () => {
  // Tracked searches (Google Search pack, 2026-12-21): AI automation agency Indiana;
  // small business automation consultant; missed call text back service; Legacy AI.
  const title = file => read(file).match(/<title>([^<]+)<\/title>/)[1];
  const targets = [
    ['AI automation agency Indiana', '/', /^AI Automation Agency in Indiana \| Legacy AI$/],
    ['small business automation consultant', '/deal/', /^Small Business Automation\b/],
    ['missed call text back service', '/missed-call/', /^Missed-Call Text-Back Service\b/],
    ['Legacy AI', '/', /Legacy AI$/],
  ];
  for (const [search, route, pattern] of targets) assert.match(title(pages[route]), pattern, `${route} should target "${search}"`);
  for (const [route, file] of Object.entries(pages)) {
    const html = read(file);
    const t = title(file).replace(/&amp;/g, '&');
    const d = html.match(/<meta name="description" content="([^"]+)"/)[1];
    assert(t.length <= 60, `${route} title is ${t.length} characters`);
    assert(d.length <= 155, `${route} description is ${d.length} characters`);
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, `${route} needs exactly one h1`);
    assert.equal((t.match(/Legacy AI/g) || []).length, 1, `${route} names the brand once in its title`);
    assert(html.includes('href="/intake/"'), `${route} needs a link to the intake lead path`);
    for (const tel of html.matchAll(/href="tel:([^"]+)"/g)) assert.equal(tel[1], '+18124123454', `${route} phone links use Legacy AI's own number`);
  }
});

test('no page marks up ratings or reviews of the business about itself', () => {
  for (const file of [...Object.values(pages), ...Object.values(generated)]) {
    if (!existsSync(file)) continue;
    for (const block of ld(read(file))) assert.doesNotMatch(JSON.stringify(block), /"@type":"(AggregateRating|Review)"/, `${file} must not carry self-review markup`);
  }
});

test('sitemap.xml is an index of the pages sitemap and the blog sitemap, and the blog is routed', () => {
  const index = read('dist/sitemap.xml');
  assert.match(index, /<sitemapindex/);
  assert.deepEqual([...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]), ['https://legacyai.space/sitemap-pages.xml', 'https://legacyai.space/blog/sitemap.xml']);
  const vercel = JSON.parse(read('vercel.json'));
  const to = source => vercel.rewrites.find(rule => rule.source === source)?.destination;
  assert.equal(to('/blog/'), '/api/blog');
  assert.equal(to('/blog'), '/api/blog');
  assert.equal(to('/blog/:slug'), '/api/blog?slug=:slug');
});

test('the service list in the structured data matches the catalog exactly', () => {
  const catalog = JSON.parse(read('dist/service-catalog.json'));
  const html = read('dist/solutions/index.html');
  const itemList = ld(html).find(b => b['@type'] === 'ItemList');
  assert(itemList, 'the solutions page needs the ItemList structured data (run npm run build:seo)');
  assert.equal(itemList.numberOfItems, catalog.services.length);
  assert.equal(itemList.itemListElement.length, catalog.services.length);
  for (const [i, item] of itemList.itemListElement.entries()) {
    assert.equal(item.item.name, catalog.services[i].name);
    assert.equal(item.item.url, `https://legacyai.space/solutions/#${catalog.services[i].id}`);
  }
});

test('the home page answers owner questions with matching FAQ structured data', () => {
  const html = read('dist/index.html');
  const faq = ld(html).find(b => b['@type'] === 'FAQPage');
  assert(faq, 'the home page needs FAQ structured data');
  assert(faq.mainEntity.length >= 5);
  for (const entry of faq.mainEntity) {
    assert.equal(entry['@type'], 'Question');
    assert(html.includes(entry.name.replace('Legacy AI for', 'it for')), `the FAQ question "${entry.name}" must be visible on the page`);
    assert(entry.acceptedAnswer.text.length > 40);
  }
});

test('the home page presents the business for local search with its offer catalog', () => {
  const html = read('dist/index.html');
  const graph = ld(html).find(b => b['@graph']);
  const org = graph['@graph'].find(node => node['@type'] === 'ProfessionalService');
  assert(org, 'the home page needs a ProfessionalService entity');
  assert.equal(org['@id'], 'https://legacyai.space/#org');
  assert(Array.isArray(org.areaServed) && org.areaServed.length >= 2, 'areaServed should name the service area');
  assert(org.contactPoint && org.contactPoint.email, 'a contact point should be present');
  const catalog = JSON.parse(read('dist/service-catalog.json'));
  const offers = ld(html).find(b => b['@type'] === 'OfferCatalog');
  assert(offers, 'the home page needs the offer catalog (run npm run build:seo)');
  assert.equal(offers['@id'], 'https://legacyai.space/#offers');
  assert.equal(org.hasOfferCatalog['@id'], offers['@id'], 'the business entity must reference the offer catalog');
  assert.equal(offers.itemListElement.length, catalog.services.length);
  assert.equal(offers.itemListElement[0].item.url, `https://legacyai.space/solutions/#${catalog.services[0].id}`);
});

test('the AI-facing files exist and the social card is a real JPEG', () => {
  const llms = read('dist/llms.txt');
  assert.match(llms, /^# Legacy AI/);
  assert(llms.includes('douglas@legacyai.space'));
  const full = read('dist/llms-full.txt');
  const catalog = JSON.parse(read('dist/service-catalog.json'));
  for (const s of catalog.services) assert(full.includes(s.name), `llms-full.txt should list ${s.name}`);
  assert(existsSync('dist/og-solutions.jpg'));
  const jpg = readFileSync('dist/og-solutions.jpg');
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
});

test('the privacy policy is linked from every public page and its quick answers match the page', () => {
  for (const [route, file] of Object.entries(pages)) {
    assert(read(file).includes('href="/privacy/"'), `${file} needs a link to the privacy policy`);
  }
  const html = read('dist/privacy/index.html');
  const faq = ld(html).find(b => b['@type'] === 'FAQPage');
  assert(faq && faq.mainEntity.length >= 3, 'the privacy policy needs FAQ structured data');
  const visible = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&');
  for (const entry of faq.mainEntity) {
    assert(visible.includes(entry.name), `the question "${entry.name}" must be visible on the privacy page`);
    assert(visible.includes(entry.acceptedAnswer.text), `the answer to "${entry.name}" must be visible on the privacy page`);
  }
  assert(read('dist/llms.txt').includes('https://legacyai.space/privacy/'), 'llms.txt should list the privacy policy');
});
