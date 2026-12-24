// The pages of the public blog (index, post, sitemap,
// feed). Plain server-rendered HTML with one
// inline stylesheet, in the site's own paper, ink and forest palette and its
// Fraunces and Inter faces, so a post reads as part of the company's site.
//
// Layouts are designed per device class, not scaled:
//   phone   (< 720px)   one column, dateline above the title, a fixed bottom bar
//   tablet  (720-1099)  a centred measure, title and dateline side by side, two-up lists
//   desktop (>= 1100)   a sticky left rail (dateline, contents) beside the article, three-up lists;
//                       from 1600px the page breathes wider
// Motion, all between 180 and 320 ms and off under prefers-reduced-motion:
//   title-settle  load   280ms cubic-bezier(.2,.7,.2,1)  the title rises 8px into place
//   rule-draw     load   320ms ease-out                   the dateline rule draws left to right
//   link-ink      hover  180ms ease                       link underlines thicken
//   action-press  press  180ms ease-out                   buttons settle under the finger

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const xml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const safeColor = value => /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : '#315344';
const anchor = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';
const dateOf = (value, zone) => { try { return new Date(value).toLocaleDateString('en-US', { timeZone: zone || 'America/Indianapolis', year: 'numeric', month: 'long', day: 'numeric' }); } catch { return ''; } };
const isoDay = value => { try { return new Date(value).toISOString().slice(0, 10); } catch { return ''; } };
const minutes = body => Math.max(1, Math.round(String(body || '').split(/\s+/).filter(Boolean).length / 220));

// The post body: paragraphs separated by a blank line; a line starting "## " is a section heading.
export function renderBody(body) {
  const headings = [];
  const html = String(body || '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).map(block => {
    const heading = /^##\s+(.+)$/.exec(block);
    if (heading && !block.includes('\n')) { const id = anchor(heading[1]); headings.push({ id, text: heading[1].trim() }); return `<h2 id="${esc(id)}">${esc(heading[1].trim())}</h2>`; }
    return `<p>${esc(block).replace(/\n/g, '<br>')}</p>`;
  }).join('\n');
  return { html, headings };
}

const CSS = accent => `
@import url('/fonts/fraunces.css');@import url('/fonts/inter.css');
:root{--paper:#f7f5ef;--ink:#182721;--accent:${accent};--surface:#ecefe8;--muted:#56605a;--line:rgb(24 39 33 / .16);--serif:'Fraunces',Georgia,'Times New Roman',serif;--sans:'Inter',system-ui,-apple-system,'Segoe UI',sans-serif;--warn:#7a4d12}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.7 var(--sans)}
a{color:var(--accent);text-decoration-thickness:1px;text-underline-offset:.2em;transition:text-decoration-thickness 180ms ease,text-underline-offset 180ms ease}a:hover,a:focus-visible{text-decoration-thickness:2px;text-underline-offset:.28em}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:2px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.skip{position:absolute;left:-9999px}.skip:focus{left:16px;top:12px;background:var(--ink);color:var(--paper);padding:10px 14px;z-index:10}
.top{display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:16px 20px 0;border-bottom:1px solid var(--line)}
.mark{font:600 20px/1 var(--serif);letter-spacing:.14em;color:var(--ink);text-decoration:none;text-transform:uppercase}.mark small{display:block;white-space:nowrap;font:500 10px/1.6 var(--sans);letter-spacing:.28em;color:var(--muted)}
.top nav{display:flex;gap:12px;font-size:14px;max-width:100%;overflow-x:auto;white-space:nowrap;scrollbar-width:none}.top nav::-webkit-scrollbar{display:none}.top nav a{color:var(--ink);text-decoration:none;padding:6px 0 12px;border-bottom:1px solid transparent;transition:border-color 180ms ease}.top nav a:hover,.top nav a[aria-current]{border-color:var(--accent)}
.wrap{max-width:1180px;margin:0 auto;padding:0 20px}
.eyebrow{font:600 12px/1.4 var(--sans);letter-spacing:.2em;text-transform:uppercase;color:var(--accent)}
.dateline{font:500 13px/1.6 var(--sans);color:var(--muted);letter-spacing:.02em}.dateline b{color:var(--ink);font-weight:600}
.rule{height:2px;background:var(--ink);transform-origin:left;animation:rule-draw 320ms ease-out both}
h1{font:500 clamp(34px,8.6vw,44px)/1.08 var(--serif);letter-spacing:-.01em;margin:14px 0 0;animation:title-settle 280ms cubic-bezier(.2,.7,.2,1) both}
.standfirst{font:400 19px/1.55 var(--serif);color:var(--muted);margin:16px 0 0}
.article{padding:26px 0 96px}.article p{margin:0 0 1.15em}.article h2{font:500 25px/1.25 var(--serif);margin:1.9em 0 .55em}
.article>p:first-of-type::first-letter{font:500 3.1em/.82 var(--serif);float:left;padding:.08em .1em 0 0;color:var(--accent)}
.spoken{margin:34px 0 0;padding:16px 0 0;border-top:1px solid var(--line);font-size:14px;color:var(--muted)}
.more{border-top:2px solid var(--ink);padding:26px 0 40px}.more h2{font:500 22px/1.2 var(--serif);margin:0 0 14px}
.list{list-style:none;margin:0;padding:0;display:grid;gap:0}.list li{padding:18px 0;border-top:1px solid var(--line)}.list li:first-child{border-top:0}
.list a{font:500 21px/1.25 var(--serif);color:var(--ink);text-decoration:none}.list a:hover{color:var(--accent)}.list p{margin:6px 0 0;color:var(--muted);font-size:15.5px;line-height:1.55}
.lead a{font-size:30px;line-height:1.12}.empty{padding:40px 0 80px;color:var(--muted);font:400 19px/1.6 var(--serif)}
.callbar{position:fixed;left:0;right:0;bottom:0;display:flex;gap:10px;padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:var(--paper);border-top:1px solid var(--line)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 20px;border:1px solid var(--ink);background:transparent;color:var(--ink);font:600 15px/1 var(--sans);text-decoration:none;border-radius:3px;cursor:pointer;transition:transform 180ms ease-out,background-color 180ms ease-out,color 180ms ease-out;flex:1}
.btn:active{transform:scale(.98)}.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.primary:hover{background:var(--ink);border-color:var(--ink)}.btn.quiet{border-color:var(--line)}.btn:hover{background:var(--surface)}
.foot{border-top:1px solid var(--line);padding:26px 0 110px;color:var(--muted);font-size:14px}.recent{font:500 22px/1.2 var(--serif);margin:30px 0 6px}
.rail{display:none}
@keyframes title-settle{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}@keyframes rule-draw{from{transform:scaleX(0)}to{transform:scaleX(1)}}@keyframes notice-drop{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:none}}
@media(min-width:720px){body{font-size:18px}.top{flex-direction:row;align-items:center;justify-content:space-between;gap:16px;padding:22px 40px}.top nav{gap:18px}.top nav a{padding:6px 0}.wrap{padding:0 40px}
 .headrow{display:grid;grid-template-columns:minmax(0,1fr) 220px;gap:36px;align-items:end;padding-top:44px}.headrow .dateline{border:1px solid var(--line);padding:14px 16px;text-align:right}
 h1{font-size:clamp(44px,6.2vw,58px)}.article{max-width:66ch;padding-bottom:64px}.standfirst{font-size:21px}
 .list{grid-template-columns:1fr 1fr;column-gap:40px}.list li:nth-child(2){border-top:0}.list .lead{grid-column:1/-1}.lead a{font-size:40px}.lead p{font-size:18px;max-width:58ch}
 .callbar{display:none}.foot{padding:30px 0 40px}}
@media(min-width:1100px){.top{padding:26px 56px}.wrap{padding:0 56px}.recent{margin-top:0}
 .post{display:grid;grid-template-columns:260px minmax(0,1fr);gap:72px;align-items:start;padding-top:56px}
 .headrow{display:block;padding-top:0}.headrow .dateline{display:none}
 .rail{display:block;position:sticky;top:32px;font-size:14px}.rail .dateline{display:block;margin:14px 0 22px}.rail ol{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}.rail li{border-bottom:1px solid var(--line)}.rail li a{display:block;padding:10px 0;color:var(--ink);text-decoration:none}.rail li a:hover{color:var(--accent)}.rail .btn{margin-top:22px;width:100%}
 h1{font-size:64px}.article{max-width:68ch;margin:0;padding-top:22px}
 .list{grid-template-columns:repeat(3,1fr);column-gap:48px}.list li:nth-child(3){border-top:0}
 .index{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);gap:72px;align-items:start;padding:56px 0 24px}.index .lead a{font-size:52px}.index ol{list-style:none;margin:0;padding:0;counter-reset:n}.index ol li{counter-increment:n;display:grid;grid-template-columns:44px 1fr;padding:16px 0;border-top:1px solid var(--line)}.index ol li::before{content:counter(n,decimal-leading-zero);font:500 15px/1.9 var(--serif);color:var(--accent)}.index ol a{font:500 21px/1.25 var(--serif);color:var(--ink);text-decoration:none}.index ol a:hover{color:var(--accent)}.index ol span{display:block;color:var(--muted);font-size:14px;margin-top:4px}}
@media(min-width:1600px){.wrap{max-width:1420px}.post{grid-template-columns:300px minmax(0,1fr);gap:112px}h1{font-size:72px}.article{font-size:19px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const header = (company, origin, current) => {
  const nav = company.ownSite
    ? `<a href="/">Thesis</a><a href="/intake/">Intake</a><a href="/solutions/">Solutions</a><a href="/board/">Board</a><a href="/deal/">The Deal</a><a href="/blog/"${current === 'blog' ? ' aria-current="page"' : ''}>Blog</a>`
    : `<a href="/blog/"${current === 'blog' ? ' aria-current="page"' : ''}>Blog</a>`;
  const mark = company.ownSite ? 'LEGACY<small>AI SOLUTIONS</small>' : esc(company.name);
  return `<a class="skip" href="#main">Skip to the post</a><header class="top"><a class="mark" href="/">${mark}</a><nav aria-label="Main navigation">${nav}</nav></header>`;
};
const footer = company => `<footer class="foot"><div class="wrap">${esc(company.name)} · <a href="/blog/">Blog</a> · <a href="/blog/feed.xml">Feed</a></div></footer>`;
// Public pages (no robots rule) record a visitor's first touch the way the main pages do
// (dist/lead-source.js), so a lead who lands on a post keeps where they came from.
const shell = ({ title, description, canonical, company, body, jsonLd = '', robots = '' }) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="description" content="${esc(description)}">${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ''}${robots ? `<meta name="robots" content="${robots}">` : ''}<link rel="alternate" type="application/rss+xml" title="${esc(company.name)} blog" href="/blog/feed.xml"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:type" content="article"><link rel="icon" href="/favicon.svg"><style>${CSS(safeColor(company.color))}</style>${jsonLd}</head><body>${body}${robots ? '' : '<script type="module" src="/lead-source.js"></script>'}</body></html>`;
const callbar = company => `<div class="callbar">${company.phone ? `<a class="btn primary" href="tel:${esc(company.phone.replace(/[^\d+]/g, ''))}">Call ${esc(company.phone)}</a>` : ''}<a class="btn" href="/blog/">All posts</a></div>`;

export function blogPostPage({ origin, post, others = [], company }) {
  const { html, headings } = renderBody(post.body);
  const url = `${origin}/blog/${post.slug}`;
  const meta = `<b>${esc(dateOf(post.published_at, company.timezone))}</b><br>${minutes(post.body)} minute read`;
  const ld = `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title, description: post.summary, datePublished: new Date(post.published_at).toISOString(), dateModified: new Date(post.updated_at || post.published_at).toISOString(), mainEntityOfPage: url, author: { '@type': 'Organization', name: company.name }, publisher: { '@type': 'Organization', name: company.name } }).replace(/</g, '\\u003c')}</script>`;
  const more = others.length ? `<section class="more wrap" aria-label="More from the blog"><h2>More from the blog</h2><ul class="list">${others.map(other => `<li><a href="/blog/${esc(other.slug)}">${esc(other.title)}</a><p>${esc(other.summary)}</p></li>`).join('')}</ul></section>` : '';
  const body = `${header(company, origin, 'post')}<main id="main"><div class="wrap post">
<aside class="rail" aria-label="About this post"><div class="rule"></div><p class="dateline">${meta}</p>${headings.length ? `<nav aria-label="In this post"><ol>${headings.map(item => `<li><a href="#${esc(item.id)}">${esc(item.text)}</a></li>`).join('')}</ol></nav>` : ''}${company.phone ? `<a class="btn primary" href="tel:${esc(company.phone.replace(/[^\d+]/g, ''))}">Call ${esc(company.phone)}</a>` : ''}<a class="btn quiet" href="/blog/">All posts</a></aside>
<article><div class="headrow"><div><p class="eyebrow">From the job</p><div class="rule"></div><h1>${esc(post.title)}</h1></div><p class="dateline">${meta}</p></div>
<div class="article"><p class="standfirst">${esc(post.summary)}</p>
${html}
<p class="spoken">Spoken on the job by ${esc(company.name)} and written up from the recording.</p></div></article></div>${more}</main>${footer(company)}${callbar(company)}`;
  return shell({ title: `${post.title} | ${company.name}`, description: post.summary, canonical: url, company, body, jsonLd: ld });
}

export function blogIndexPage({ origin, posts, company }) {
  const [lead, ...rest] = posts;
  const zone = company.timezone;
  const body = `${header(company, origin, 'blog')}<main id="main"><div class="wrap">${lead ? `
<h1 class="vh">${esc(company.name)} blog</h1><div class="index"><section aria-label="Latest post"><p class="eyebrow">From the job</p><div class="rule"></div><ul class="list"><li class="lead"><a href="/blog/${esc(lead.slug)}">${esc(lead.title)}</a><p>${esc(lead.summary)}</p><p class="dateline">${esc(dateOf(lead.published_at, zone))} · ${minutes(lead.body)} minute read</p></li></ul></section>
${rest.length ? `<section aria-label="Recent posts"><h2 class="recent">Recent</h2><ol>${rest.slice(0, 6).map(post => `<li><div><a href="/blog/${esc(post.slug)}">${esc(post.title)}</a><span>${esc(dateOf(post.published_at, zone))}</span></div></li>`).join('')}</ol></section>` : '<section aria-label="About this blog"><p class="standfirst" style="margin-top:0">Notes from the work, in our own words.</p></section>'}</div>
${rest.length > 6 ? `<section class="more" aria-label="Earlier posts"><h2>Earlier</h2><ul class="list">${rest.slice(6).map(post => `<li><a href="/blog/${esc(post.slug)}">${esc(post.title)}</a><p>${esc(post.summary)}</p></li>`).join('')}</ul></section>` : ''}
<noscript></noscript>` : `<p class="eyebrow" style="padding-top:44px">From the job</p><div class="rule"></div><h1>Blog</h1><p class="empty">Nothing has been published here yet.</p>`}</div></main>${footer(company)}${callbar(company)}`;
  // Below the desktop width the "Recent" column is an ordinary list under the lead post.
  return shell({ title: `Blog | ${company.name}`, description: `Notes from the work, from ${company.name}.`, canonical: `${origin}/blog/`, company, body: body.replace('<noscript></noscript>', '') }).replace('</style>', `@media(max-width:1099px){.index{padding:36px 0 8px}.index ol{list-style:none;margin:8px 0 0;padding:0}.index ol li{padding:16px 0;border-top:1px solid var(--line)}.index ol a{font:500 21px/1.25 var(--serif);color:var(--ink);text-decoration:none}.index ol span{display:block;color:var(--muted);font-size:14px;margin-top:4px}}@media(min-width:720px) and (max-width:1099px){.index ol{display:grid;grid-template-columns:1fr 1fr;column-gap:40px}}</style>`);
}

export const notFoundPage = ({ origin, company }) => shell({ title: `Post not found | ${company.name}`, description: 'This post is not here.', company, robots: 'noindex', body: `${header(company, origin, 'post')}<main id="main"><div class="wrap"><p class="eyebrow" style="padding-top:44px">Blog</p><div class="rule"></div><h1>That post is not here</h1><p class="empty">It may have been taken down. <a href="/blog/">See all posts.</a></p></div></main>${footer(company)}` });

export const blogSitemap = ({ origin, posts }) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${xml(origin)}/blog/</loc>${posts[0] ? `\n    <lastmod>${isoDay(posts[0].updated_at || posts[0].published_at)}</lastmod>` : ''}\n  </url>\n${posts.map(post => `  <url>\n    <loc>${xml(origin)}/blog/${xml(post.slug)}</loc>\n    <lastmod>${isoDay(post.updated_at || post.published_at)}</lastmod>\n  </url>\n`).join('')}</urlset>\n`;

export const blogFeed = ({ origin, posts, company }) => `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${xml(company.name)} blog</title><link>${xml(origin)}/blog/</link><description>Notes from the work, from ${xml(company.name)}.</description>\n${posts.slice(0, 30).map(post => `<item><title>${xml(post.title)}</title><link>${xml(origin)}/blog/${xml(post.slug)}</link><guid>${xml(origin)}/blog/${xml(post.slug)}</guid><pubDate>${new Date(post.published_at).toUTCString()}</pubDate><description>${xml(post.summary)}</description></item>\n`).join('')}</channel></rss>\n`;
