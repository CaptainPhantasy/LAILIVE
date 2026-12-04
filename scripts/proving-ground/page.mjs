// The proving ground's own two pieces of interface: the captured-mail page at
// /__proving/ and the small badge added to every application page. Both use the
// product's existing type and colour (fonts and tokens from dist/), so the test
// instrument reads as part of the same system. Neither is shipped to production.
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const linked = text => esc(text).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]]/g, url => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);
const when = iso => new Date(iso).toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });

// Added to each HTML page the application serves: a fixed label saying this is the
// proving ground, and a notice whenever an action on the page needed a service that
// is not connected here (so an AI or payment step fails where the person can see it).
export function badge(html) {
  const addition = `<div id="pg-badge" style="position:fixed;left:8px;bottom:8px;z-index:2147483646;font:600 11px/1 Inter,system-ui,sans-serif;letter-spacing:.06em;padding:6px 8px;border-radius:3px;background:#7a4d12;color:#fff;pointer-events:none">PROVING GROUND · TEST DATA</div>
<div id="pg-notices" role="status" aria-live="polite" style="position:fixed;left:8px;right:8px;bottom:36px;z-index:2147483647;display:grid;gap:6px;justify-items:start;pointer-events:none;font:500 13px/1.35 Inter,system-ui,sans-serif"></div>
<script>(()=>{let last=0,started=false;const box=()=>document.getElementById('pg-notices');
const show=t=>{const b=box();if(!b||[...b.children].some(n=>n.textContent===t))return;const n=document.createElement('div');n.textContent=t;n.style.cssText='background:#9b2f25;color:#fff;padding:8px 10px;border-radius:4px;max-width:520px;box-shadow:0 4px 14px rgb(0 0 0 / .18)';b.append(n);setTimeout(()=>n.remove(),12000);};
const check=async()=>{try{const r=await realFetch('/__proving/outside?after='+last,{cache:'no-store'});const d=await r.json();if(started)for(const c of d.calls)if(/^blocked/.test(c.outcome))show(c.outcome.replace(/^blocked: /,'')+' (this action needed '+c.service+').');last=d.last;started=true;}catch{}};
const realFetch=window.fetch.bind(window);window.fetch=async(...a)=>{try{return await realFetch(...a);}finally{setTimeout(check,150);}};
// A form post reloads the page; anything blocked in the few seconds before load is shown too.
realFetch('/__proving/outside?after=0',{cache:'no-store'}).then(r=>r.json()).then(d=>{const cut=Date.now()-4000;for(const c of d.calls)if(/^blocked/.test(c.outcome)&&Date.parse(c.at)>cut)show(c.outcome.replace(/^blocked: /,'')+' (this action needed '+c.service+').');last=d.last;started=true;}).catch(()=>{started=true;});})();</script>`;
  return html.includes('</body>') ? html.replace('</body>', `${addition}</body>`) : `${html}${addition}`;
}

// Captured HTML mail is shown in a sandboxed frame. Its buttons (approve a quote, review a
// document) lead to pages that refuse to be framed, so every link in the message opens a
// new tab instead of navigating the frame.
export function mailFrame(html) {
  const base = '<base target="_blank">';
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, match => `${match}${base}`) : `${base}${html}`;
}

export function provingPage({ mail, calls, crons, cronRuns, toLocal, ai }) {
  const newest = [...mail].reverse();
  const rows = newest.map(message => `<li><button type="button" class="row" data-mail="${message.id}"><span class="subject">${esc(message.subject || '(no subject)')}</span><span class="meta">${esc(message.to.join(', '))}</span><span class="meta mono">#${message.id} · ${esc(when(message.at))}${message.seed ? ' · seed' : ''}${message.attachments.length ? ` · ${message.attachments.length} file${message.attachments.length === 1 ? '' : 's'}` : ''}</span></button></li>`).join('');
  const letters = newest.map(message => `<article class="letter" id="mail-${message.id}" hidden>
<h2>${esc(message.subject || '(no subject)')}</h2>
<dl><dt>To</dt><dd>${esc(message.to.join(', '))}</dd><dt>From</dt><dd>${esc(message.from || '(the webhook sets the sender)')}</dd>${message.replyTo ? `<dt>Reply to</dt><dd>${esc(message.replyTo)}</dd>` : ''}<dt>Captured</dt><dd>${esc(when(message.at))} Indianapolis · through ${esc(message.via)}${message.seed ? ' · produced while the test data was being created' : ''}</dd></dl>
${message.attachments.length ? `<p class="files">${message.attachments.map((file, index) => `<a class="file" href="/__proving/mail/${message.id}/attachment/${index}" target="_blank" rel="noopener">${esc(file.filename)}</a>`).join('')}</p>` : ''}
${message.html ? `<h3>As the recipient sees it</h3><iframe title="Message ${message.id} as HTML" loading="lazy" data-src="/__proving/mail/${message.id}/html"></iframe>` : ''}
<h3>Plain text</h3><pre>${linked(toLocal(message.text))}</pre></article>`).join('');
  const cronForms = crons.map(path => `<form method="post" action="/__proving/cron" class="cron"><input type="hidden" name="path" value="${esc(path)}"><code>${esc(path)}</code><input name="query" aria-label="Query string for ${esc(path)}" placeholder="${path === '/api/owner/digest' ? 'force=1&amp;slot=noon' : 'query (optional)'}"><button>Run now</button></form>`).join('');
  const runs = cronRuns.map(run => `<li><p><code>${esc(run.target)}</code> answered <strong>${run.status}</strong> at ${esc(when(run.at))}${run.mail.length ? ` and produced mail ${run.mail.map(id => `<a href="#" data-open="${id}">#${id}</a>`).join(', ')}` : ' and produced no mail'}</p><pre>${esc(run.body)}</pre></li>`).join('');
  const callRows = [...calls].reverse().slice(0, 200).map(call => `<tr><td class="mono">${esc(when(call.at))}</td><td>${esc(call.service)}</td><td class="mono">${esc(call.method)} ${esc(call.url)}</td><td>${esc(call.outcome)}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Proving ground · captured mail</title>
<link rel="stylesheet" href="/fonts/fraunces.css"><link rel="stylesheet" href="/fonts/inter.css"><link rel="stylesheet" href="/fonts/mono.css">
<style>
:root{--paper:#f7f5ef;--sheet:#fbfaf6;--select:#e3eae2;--ink:#182721;--muted:#56605a;--moss:#315344;--deep:#193c32;--amber:#7a4d12;--line:rgb(24 39 33 / .14);--line-strong:rgb(24 39 33 / .24);--serif:'Fraunces',Georgia,serif;--sans:'Inter',system-ui,sans-serif;--mono:'JetBrains Mono',ui-monospace,Menlo,monospace;--ease:cubic-bezier(.2,.7,.3,1)}
*{box-sizing:border-box}html{background:var(--paper);color:var(--ink);font:400 15px/1.5 var(--sans)}body{margin:0}
a{color:var(--moss)}a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--moss);outline-offset:2px}
header{padding:20px 16px 12px;border-bottom:1px solid var(--line)}
header p{margin:4px 0 0;color:var(--muted);max-width:72ch}
h1{font:500 1.75rem/1.15 var(--serif);margin:0}h2{font:500 1.25rem/1.25 var(--serif);margin:0 0 8px}h3{font:600 .75rem/1 var(--sans);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:20px 0 8px}
.tag{display:inline-block;font:600 .6875rem/1 var(--sans);letter-spacing:.08em;background:var(--amber);color:#fff;padding:5px 7px;border-radius:3px;margin-bottom:10px}
nav{display:flex;gap:16px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--line);font-weight:500}
main{display:grid;grid-template-columns:1fr}
section{padding:16px;border-bottom:1px solid var(--line);min-width:0}
ul,ol{list-style:none;margin:0;padding:0}
.row{display:grid;gap:2px;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid var(--line);padding:12px 8px;font:inherit;color:inherit;cursor:pointer;border-radius:4px;transition:background-color 200ms var(--ease)}
.row:hover{background:var(--sheet)}.row[aria-current=true]{background:var(--select)}
.subject{font-weight:600}.meta{color:var(--muted);font-size:.8125rem;overflow-wrap:anywhere}.mono{font-family:var(--mono);font-size:.75rem}
.letter{animation:arrive 240ms var(--ease)}@keyframes arrive{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.letter{animation:none}.row{transition:none}}
dl{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;margin:0;font-size:.875rem}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:400 .8125rem/1.55 var(--mono);background:var(--sheet);border:1px solid var(--line);border-radius:4px;padding:12px;margin:0}
iframe{width:100%;height:560px;border:1px solid var(--line-strong);border-radius:4px;background:#fff}
.files{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0 0}.file{display:inline-block;padding:8px 12px;border:1px solid var(--line-strong);border-radius:4px;background:var(--sheet);font-weight:500;text-decoration:none}
.cron{display:grid;grid-template-columns:1fr;gap:6px;padding:10px 0;border-bottom:1px solid var(--line)}
code{font:400 .8125rem var(--mono)}input{font:inherit;padding:8px 10px;border:1px solid var(--line-strong);border-radius:4px;background:#fff;min-width:0}
button{font:600 .875rem var(--sans)}.cron button{padding:9px 14px;border-radius:4px;border:1px solid var(--deep);background:var(--deep);color:#fff;cursor:pointer;min-height:40px}
.runs li{padding:12px 0;border-bottom:1px solid var(--line)}.runs p{margin:0 0 6px}
.calls{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.8125rem}th,td{text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
.empty{color:var(--muted)}
#back{display:none;margin-bottom:12px;padding:8px 12px;border:1px solid var(--line-strong);border-radius:4px;background:var(--sheet);cursor:pointer}
@media (max-width:719px){body.reading #inbox{display:none}body:not(.reading) #reader{display:none}body.reading #back{display:inline-block}}
@media (min-width:720px){header,nav{padding-left:24px;padding-right:24px}section{padding:20px 24px}.mailgrid{display:grid;grid-template-columns:minmax(260px,38%) 1fr;gap:0;border-bottom:1px solid var(--line)}.mailgrid section{border-bottom:0}#inbox{border-right:1px solid var(--line);max-height:calc(100vh - 150px);overflow:auto;position:sticky;top:0}.cron{grid-template-columns:minmax(220px,1.2fr) 1fr auto;align-items:center}}
@media (min-width:1200px){main{grid-template-columns:minmax(0,1fr) 400px;align-items:start}.mailgrid{grid-column:1;grid-row:1 / span 3;border-right:1px solid var(--line);border-bottom:0;min-height:calc(100vh - 150px)}.mailgrid{grid-template-columns:340px 1fr}.cron{grid-template-columns:1fr auto}.cron code{grid-column:1 / -1}main>section{grid-column:2}}
</style></head><body>
<header><span class="tag">PROVING GROUND · TEST DATA</span><h1>Captured mail</h1><p>Every message the application tried to send in this run. Nothing was delivered: read here what the owner or the customer would have received. ${ai ? 'AI is connected through the key in this shell.' : 'AI is not connected, so AI actions fail with a visible notice.'}</p></header>
<nav aria-label="Proving ground"><a href="/owner/">Owner workspace</a><a href="/admin/">Platform console</a><a href="/">Public site</a><a href="#scheduled">Scheduled jobs</a><a href="#outside">Outside calls</a><a href="/__proving/">Reload</a></nav>
<main>
<div class="mailgrid"><section id="inbox" aria-label="Captured messages"><h3 style="margin-top:0">${mail.length} message${mail.length === 1 ? '' : 's'}, newest first</h3>${rows ? `<ul>${rows}</ul>` : '<p class="empty">No mail has been captured yet. Approve a document, run a scheduled job, or submit a form.</p>'}</section>
<section id="reader" aria-live="polite"><button type="button" id="back">Back to the list</button><p class="empty" id="pick">${mail.length ? 'Choose a message to read it.' : ''}</p>${letters}</section></div>
<section id="scheduled"><h2>Scheduled jobs</h2><p class="meta">The paths in vercel.json's cron list. Run now calls the route the way Vercel Cron does, with this run's cron secret.</p>${cronForms}${runs ? `<h3>Runs this session</h3><ol class="runs">${runs}</ol>` : ''}</section>
<section id="outside"><h2>Outside calls</h2><p class="meta">Each request the application made to another service, and what the proving ground did with it.</p>${callRows ? `<div class="calls"><table><thead><tr><th>When</th><th>Service</th><th>Request</th><th>Outcome</th></tr></thead><tbody>${callRows}</tbody></table></div>` : '<p class="empty">None yet.</p>'}</section>
</main>
<script>
const open=(id,keepUrl)=>{document.querySelectorAll('.letter').forEach(el=>el.hidden=el.id!=='mail-'+id);document.querySelectorAll('.row').forEach(el=>el.setAttribute('aria-current',String(el.dataset.mail===String(id))));const letter=document.getElementById('mail-'+id);if(!letter)return;const frame=letter.querySelector('iframe');if(frame&&!frame.src)frame.src=frame.dataset.src;document.getElementById('pick').hidden=true;document.body.classList.add('reading');if(!keepUrl)history.replaceState(null,'','#mail-'+id);if(matchMedia('(max-width:719px)').matches)scrollTo(0,0);};
document.querySelectorAll('.row').forEach(row=>row.onclick=()=>open(row.dataset.mail));
document.querySelectorAll('[data-open]').forEach(link=>link.onclick=event=>{event.preventDefault();open(link.dataset.open);document.getElementById('reader').scrollIntoView({behavior:'smooth'});});
document.getElementById('back').onclick=()=>{document.body.classList.remove('reading');history.replaceState(null,'','#');};
// On a wide screen the newest message is shown without being asked for; that must not
// replace the address, or a link to #scheduled or #outside would lose its section.
const wanted=location.hash.match(/^#mail-(\\d+)$/);if(wanted)open(wanted[1]);else if(matchMedia('(min-width:720px)').matches){const first=document.querySelector('.row');if(first)open(first.dataset.mail,true);document.body.classList.remove('reading');}
</script></body></html>`;
}
