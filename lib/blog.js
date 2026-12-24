import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { SITE } from './site-facts.js';
import { blogFeed, blogIndexPage, blogPostPage, blogSitemap, notFoundPage } from './blog-pages.js';

// The public blog: /blog/ (index), /blog/<slug> (a post), /blog/sitemap.xml and
// /blog/feed.xml, by the rewrites in vercel.json. It only reads. Posts marked
// 'published' in the website's own table are shown, and nothing else.
const COMPANY = Object.freeze({ name: SITE.name, color: SITE.color, domain: SITE.domain, trade: '', phone: SITE.phone, ownSite: true, timezone: 'America/Indianapolis' });
const ORIGIN = `https://${SITE.domain}`;

export function createBlog({ getDb, log = entry => console.info(JSON.stringify(entry)) }) {
  let ready;
  const ensure = () => ready ||= (async () => {
    await getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_blog_posts (id uuid PRIMARY KEY, slug text NOT NULL UNIQUE, title text NOT NULL, summary text NOT NULL DEFAULT '', body text NOT NULL, status text NOT NULL DEFAULT 'draft', published_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now())`));
    await getDb().execute(sql.raw('ALTER TABLE legacy_blog_posts ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  // Public pages are never served from a stored copy without asking: a post taken down is
  // gone on the next request, from a browser or a shared cache alike. An unchanged page
  // costs only a 304.
  const fresh = (request, body, type, status = 200) => {
    const headers = { 'Content-Type': type, 'Cache-Control': status === 200 ? 'public, max-age=0, s-maxage=0, must-revalidate' : 'no-store' };
    if (status !== 200) return new Response(body, { status, headers });
    headers.ETag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
    if (request.headers.get('if-none-match') === headers.ETag) return new Response(null, { status: 304, headers });
    return new Response(body, { status, headers });
  };
  const rows = async query => (await getDb().execute(query)).rows;
  return async request => {
    try {
      if (!['GET', 'HEAD'].includes(request.method)) return Response.json({ error: 'GET required.' }, { status: 405, headers: { 'Cache-Control': 'no-store' } });
      await ensure();
      const url = new URL(request.url), html = 'text/html; charset=utf-8';
      const view = url.searchParams.get('view') || '', slug = String(url.searchParams.get('slug') || '').trim().slice(0, 90).replace(/\/$/, '');
      // The sitemap names every published post (a sitemap file holds 50,000); the feed and
      // the index show the newest.
      if (view === 'sitemap' || slug === 'sitemap.xml') return fresh(request, blogSitemap({ origin: ORIGIN, posts: await rows(sql`SELECT slug, published_at, updated_at FROM legacy_blog_posts WHERE status='published' ORDER BY published_at DESC LIMIT 45000`) }), 'application/xml; charset=utf-8');
      const newest = limit => rows(sql`SELECT slug, title, summary, body, published_at, updated_at FROM legacy_blog_posts WHERE status='published' ORDER BY published_at DESC LIMIT ${limit}`);
      if (view === 'feed' || slug === 'feed.xml') return fresh(request, blogFeed({ origin: ORIGIN, posts: await newest(30), company: COMPANY }), 'application/rss+xml; charset=utf-8');
      if (!slug) return fresh(request, blogIndexPage({ origin: ORIGIN, posts: await newest(200), company: COMPANY }), html);
      const post = (await rows(sql`SELECT slug, title, summary, body, published_at, updated_at FROM legacy_blog_posts WHERE status='published' AND slug=${slug}`))[0];
      if (!post) return fresh(request, notFoundPage({ origin: ORIGIN, company: COMPANY }), html, 404);
      const others = await rows(sql`SELECT slug, title, summary FROM legacy_blog_posts WHERE status='published' AND slug<>${slug} ORDER BY published_at DESC LIMIT 3`);
      return fresh(request, blogPostPage({ origin: ORIGIN, post, others, company: COMPANY }), html);
    } catch (error) {
      log({ event: 'blog_error', error: String(error?.message || error).slice(0, 160) });
      return new Response('The blog could not be loaded.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
  };
}
