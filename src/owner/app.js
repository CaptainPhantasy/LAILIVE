import { mountPaymentsPanel } from '../shared/payments-panel.js';
import { nextPath } from './next.js';
import { loadedNotice, signedOutNotice, sectionCounts, markPaidNotice, closeLinkNotice } from './words.js';
const NEXT=nextPath(location.search);
const $=id=>document.getElementById(id);
const node=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;return el;};
let auth;
let paHistory=[];
// The result of the last action. It is fixed to the window (owner.css), so it is in view
// wherever on the page the button was. A success clears itself; a problem stays until
// the next action replaces it. The standing count of records lives in #summary.
let statusTimer, doorConfigured;
function status(text,error=false){const el=$('status');clearTimeout(statusTimer);el.textContent=text;el.classList.toggle('error',error);if(text&&!error)statusTimer=setTimeout(()=>{el.textContent='';},8000);}
function summary(text,error=false){const el=$('summary');el.textContent=text;el.hidden=!text;el.classList.toggle('error',error);}
// Where a lead first came from, in the words lib/lead-source.js gave it.
const sourceLine=source=>source?`${source.label}${source.landing?`, landed on ${source.landing}`:''}`:'Not recorded';
function showLogin(){ $('workspace').hidden=true; $('login').hidden=false; }
// The door is a password and an HttpOnly cookie now. No provider, no redirect, and the
// browser attaches the cookie on its own, so nothing here handles a token.
async function api(path,options={}){
  const r=await fetch(path,{...options,headers:{Accept:'application/json',...(options.body?{'Content-Type':'application/json'}:{})},cache:'no-store'});
  if(r.status===401){ showLogin(); throw Object.assign(Error('Enter your owner password to open your workspace.'),{data:{}}); }
  if(!r.ok){let data;try{data=await r.json();}catch{}throw Object.assign(Error(data?.error||'The request could not be completed.'),{data});}
  return r;
}
function action(label,fn){const b=node('button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{const said=await fn();if(said&&typeof said==='object')status(said.text,said.error);else status(said||'');}catch(e){status(e.message,true);}finally{b.disabled=false;}};return b;}
async function refresh(){
  status('Loading your private records…');
  const keys=['contacts','inquiries','jobs','documents','invoices','status','preferences','activity'];
  const paths={contacts:'/api/owner/contacts',inquiries:'/api/owner/inquiries',jobs:'/api/owner/jobs',documents:'/api/owner/documents',invoices:'/api/owner/invoices',status:'/api/owner/status',preferences:'/api/owner/preferences',activity:'/api/owner/activity'};
  const results=await Promise.allSettled(keys.map(key=>api(paths[key]).then(r=>r.json())));
  const data={}, failed=[];
  results.forEach((result,index)=>{const key=keys[index];if(result.status==='fulfilled')data[key]=result.value;else failed.push(key);});
  const unauthorized=results.some(result=>result.status==='rejected'&&String(result.reason?.message||'').includes('owner password'));
  if(!unauthorized){$('login').hidden=true;$('workspace').hidden=false;if(!$('payments').dataset.mounted){$('payments').dataset.mounted='1';mountPaymentsPanel($('payments'),{endpoint:'/api/owner/payments'});}}
  const fail=(container,label)=>{$(container).replaceChildren();$(container).append(node('p',`${label} could not be loaded. Use Refresh records to retry.`));};
  if(data.contacts){
    $('contacts').replaceChildren();
    if(!data.contacts.contacts.length)$('contacts').append(node('p','No identifying visitor details have been saved yet.'));
    data.contacts.contacts.forEach(contact=>{
      const a=node('article',''); const primary=contact.identifiers.find(x=>x.kind==='name')||contact.identifiers.find(x=>x.kind==='company')||contact.identifiers[0];
      a.append(node('h3',primary.value));
      contact.identifiers.forEach(x=>a.append(node('p',`${x.kind}: ${x.value}`)));
      const context=node('p',`Last seen ${new Date(contact.lastSeen).toLocaleString()} · ${contact.pages.join(', ')}`);context.className='muted';a.append(context);
      a.append(node('p',`Came from: ${sourceLine(contact.source)}`));
      if(contact.ipAddresses.length)a.append(node('p',`IP context: ${contact.ipAddresses.join(', ')}`));
      a.append(node('p',`Permission signals at last capture: inquiry reply ${contact.signals.inquiryReply?'checked':'not checked'}; marketing ${contact.signals.marketing?'checked':'not checked'}. A checked box in a draft is not a submitted request.`));
      a.append(action('See sources',async()=>{const data=await api(`/api/owner/contacts?evidence=${encodeURIComponent(contact.visitorId)}`).then(r=>r.json());$('detail').hidden=false;$('detail').replaceChildren(node('h2',`Sources for ${primary.value}`));data.evidence.forEach(e=>$('detail').append(node('p',`${new Date(e.created_at).toLocaleString()} · ${e.page} · ${e.field_name}: ${e.identifiers.map(x=>`${x.kind}=${x.value}`).join('; ')}`)));$('detail').scrollIntoView({behavior:'smooth'});}));
      $('contacts').append(a);
    });
  } else fail('contacts','Visitor contacts');
  if(data.inquiries){
    $('inquiries').replaceChildren();
    if(!data.inquiries.inquiries.length)$('inquiries').append(node('p','No inquiries received yet.'));
    data.inquiries.inquiries.forEach(inquiry=>{const a=node('article','');const from=node('p',`Came from: ${sourceLine(inquiry.source)}`);from.className='muted';a.append(node('h3',`${inquiry.name}${inquiry.company?' · '+inquiry.company:''}`),node('p',inquiry.message.slice(0,250)),from,action('Review inquiry',()=>detail(inquiry.id)));$('inquiries').append(a);});
    // Quotes the owner sent are kept apart from what visitors submitted, and each one
    // still opens the same view, where a follow-up draft is prepared and reopened.
    const quotes=data.inquiries.quotes||[];
    $('quote-records').replaceChildren();
    if(!quotes.length)$('quote-records').append(node('p','No quotes sent yet.'));
    quotes.forEach(quote=>{const a=node('article','');a.append(node('h3',`${quote.name||quote.email}${quote.company?' · '+quote.company:''}`),node('p',quote.message.slice(0,250)),action('Open quote follow-up',()=>detail(quote.id)));$('quote-records').append(a);});
  } else {fail('inquiries','Inquiries');fail('quote-records','Sent quotes');}
  if(data.jobs){
    $('jobs').replaceChildren();
    if(!data.jobs.jobs.length)$('jobs').append(node('p','No jobs yet.'));
    data.jobs.jobs.forEach(job=>{
      const a=node('article','');
      a.append(node('h3',`${job.customer} · ${job.jobId}`),node('p',`${job.status.replace('_',' ')}${job.service?' · '+job.service:''}${job.technician?' · '+job.technician:''}${job.source?' · '+job.source:''}`));
      // When the job is, in Indiana time whatever device the owner is on.
      const when=job.scheduledAt?new Date(job.scheduledAt):null;
      const time=opts=>when.toLocaleString('en-US',{timeZone:'America/Indiana/Indianapolis',...opts});
      a.append(node('p',when&&!Number.isNaN(when.getTime())?`${time({weekday:'long',month:'long',day:'numeric'})} at ${time({hour:'numeric',minute:'2-digit',timeZoneName:'short'})} (Indiana time)`:'Time not set'));
      if(job.notes){const notes=node('p',`Notes: ${job.notes}`);notes.className='muted';a.append(notes);}
      // Opens the job page (the one the technician uses). The session is checked again when it is followed.
      const links=node('p','');links.className='invoice-actions';
      const open=node('a','Open job');open.href=`/api/owner/jobs?open=${encodeURIComponent(job.jobId)}`;open.target='_blank';open.rel='noopener noreferrer';links.append(open);
      a.append(links);
      // Before and after photos kept with the job (PR 74).
      const kept=job.photos;if(kept&&(kept.required||kept.before||kept.after)){const line=node('p',kept.before||kept.after?`Photos kept with the job: ${kept.before} before, ${kept.after} after.`:'Photos: none yet. A before and an after photo are part of this job.');line.className='muted';a.append(line);}
      $('jobs').append(a);
    });
  } else fail('jobs','Jobs');
  if(data.documents){
    $('documents').replaceChildren();
    if(!data.documents.documents.length)$('documents').append(node('p','No documents yet.'));
    data.documents.documents.forEach(doc=>{
      const a=node('article','');
      a.append(node('h3',`${doc.title} · ${doc.kind.replaceAll('_',' ')}`),node('p',`${doc.status}${doc.recipient?' · '+doc.recipient:''}${doc.reference?' · '+doc.reference:''}`));
      const links=node('p','');links.className='invoice-actions';
      for(const [label,url] of [['Open review',doc.reviewUrl],['Download PDF',doc.pdfUrl],['Sign-off page',doc.signoffUrl],['Signed PDF',doc.signedPdfUrl]]){
        if(!url)continue;const l=node('a',label);l.href=url;l.target='_blank';l.rel='noopener noreferrer';links.append(l);
      }
      a.append(links);$('documents').append(a);
    });
  } else fail('documents','Documents');
  if(data.invoices){
    const openInvoices=data.invoices.invoices.filter(invoice=>invoice.status==='open');
    const closedInvoices=data.invoices.invoices.filter(invoice=>invoice.status!=='open').slice(0,5);
    $('invoices').replaceChildren();
    if(!openInvoices.length)$('invoices').append(node('p','No open invoices.'));
    openInvoices.forEach(invoice=>{
      const a=node('article','');
      const late=invoice.daysLate>0?` · ${invoice.daysLate} day${invoice.daysLate===1?'':'s'} late`:'';
      a.append(node('h3',`${invoice.title} · ${invoice.recipient||'No customer email'}`),node('p',`$${(invoice.amountCents/100).toFixed(2)} · due ${invoice.dueDate}${late}`));
      const actions=node('p','');actions.className='invoice-actions';
      const link=node('a','Open customer reminder');link.href=invoice.reminderUrl;link.target='_blank';link.rel='noopener noreferrer';actions.append(link);
      if(invoice.documentUrl){const pdf=node('a','Download invoice');pdf.href=invoice.documentUrl;pdf.target='_blank';pdf.rel='noopener noreferrer';actions.append(pdf);}
      actions.append(action('Mark paid',async()=>{const result=await api('/api/owner/invoices',{method:'POST',body:JSON.stringify({document_id:invoice.documentId})}).then(r=>r.json());await refresh();return markPaidNotice(invoice.title,result);}));
      a.append(actions);$('invoices').append(a);
    });
    if(closedInvoices.length){
      $('invoices').append(node('h3','Recently closed'));
      closedInvoices.forEach(invoice=>{
        const a=node('article','');
        a.append(node('h3',`${invoice.title} · ${invoice.recipient||'No customer email'}`),node('p',`$${(invoice.amountCents/100).toFixed(2)} · ${invoice.status}${invoice.paidAt?' · paid '+new Date(invoice.paidAt).toLocaleDateString():''} · due ${invoice.dueDate}`));
        const links=node('p','');links.className='invoice-actions';
        if(invoice.documentUrl){const l=node('a','Download invoice');l.href=invoice.documentUrl;l.target='_blank';l.rel='noopener noreferrer';links.append(l);}
        // Paid by hand while Stripe was unreachable: the link the customer holds still works until it is closed.
        if(invoice.payLinkOpen){a.append(node('p','The Stripe pay link for this invoice is still open.'));links.append(action('Close the pay link',async()=>{let result;try{result=await api('/api/owner/invoices',{method:'POST',body:JSON.stringify({document_id:invoice.documentId})}).then(r=>r.json());}catch(e){if(e.data?.warning)return closeLinkNotice(invoice.title,e.data);throw e;}await refresh();return closeLinkNotice(invoice.title,result);}));}
        a.append(links);$('invoices').append(a);
      });
    }
  } else fail('invoices','Invoices');
  if(data.activity){
    $('activity').replaceChildren();
    const block=(title,items,render)=>{$('activity').append(node('h3',title));if(!items.length)$('activity').append(node('p',`No ${title.toLowerCase()}.`));items.forEach(item=>{const a=node('article','');a.append(node('p',render(item)));$('activity').append(a);});};
    block('Calls & messages',data.activity.calls,c=>`${c.visitor_name||c.contact||'Caller'} · ${c.channel} · ${c.kind.replaceAll('_',' ')} · ${new Date(c.created_at).toLocaleString()}${c.summary?' — '+c.summary:''}`);
    block('Bookings',data.activity.bookings,b=>`${new Date(b.starts_at).toLocaleString()} – ${new Date(b.ends_at).toLocaleTimeString()} · ${b.status}`);
    block('Reviews',data.activity.reviews,r=>`${r.customer_name} · ${r.status}${r.rating?' · '+r.rating+'/5':''}${r.feedback?' — '+r.feedback:''}`);
    block('Follow-ups',data.activity.followups,f=>`${f.name||f.email||'Inquiry'} · step ${f.step} · ${f.status} · due ${new Date(f.due_at).toLocaleString()} — ${f.subject}`);
  } else fail('activity','Activity');
  if(data.status){
    $('updates').replaceChildren();
    $('updates').append(node('p',`Daily update: noon and 6:00 pm, ${data.status.digest.timezone} (email only).`));
    $('updates').append(node('p',data.status.assistant.conversationsConnected?'Assistant conversations: connected.':'Assistant conversations: not connected yet. Legacy AI connects this for you during setup.'));
  } else fail('updates','Daily updates');
  if(data.preferences){
    const choices=data.preferences.choices||{};
    $('notify-digest').checked=choices.digest!==false;
    $('notify-chase').checked=choices.chase!==false;
    $('notify-status').textContent='';$('notify-status').classList.remove('error');
  } else {
    $('notify-status').textContent='Notification choices could not be loaded. Use Refresh records to retry.';
    $('notify-status').classList.add('error');
  }
  // Every section answering "sign in" is the door being shut, not eight failures.
  if(unauthorized){summary('');status(signedOutNotice(doorConfigured));return;}
  const notice=loadedNotice(data,failed);summary(notice.text,notice.error);status('');
  for(const [key,count] of Object.entries(sectionCounts(data))){const badge=$('count-'+key);if(badge)badge.textContent=count?String(count):'';}
}
async function detail(id){
  const {inquiry}=await api(`/api/owner/inquiries?id=${encodeURIComponent(id)}`).then(r=>r.json());
  $('detail').hidden=false;$('detail').replaceChildren(node('h2',inquiry.name||'Quote you sent'),node('p',inquiry.email),node('p',`Came from: ${sourceLine(inquiry.source)}${inquiry.source?.referrer?` · linked from ${inquiry.source.referrer}`:''}`),node('pre',inquiry.message),node('h3','Recorded consent'));
  if(!inquiry.consent.length)$('detail').append(node('p','None. You sent this quote; the customer did not submit an inquiry, so no email or marketing choice is on record.'));
  inquiry.consent.forEach(c=>$('detail').append(node('p',`${c.purpose}: ${c.choice} · ${new Date(c.created_at).toLocaleString()} · ${c.notice_text}`)));
  $('detail').append(action('Prepare a reply draft',async()=>{status('Preparing a draft; no email will be sent.');const {draft}=await api('/api/owner/follow-up',{method:'POST',body:JSON.stringify({inquiryId:id,instructions:''})}).then(r=>r.json());const saved=node('p','Saved as a draft. Nothing has been sent.');$('detail').append(node('h3',draft.subject),node('pre',draft.body),saved);saved.scrollIntoView({behavior:'smooth',block:'nearest'});return `Reply draft saved for ${inquiry.name}: "${draft.subject}". Nothing has been sent.`;}));
  inquiry.drafts.forEach(d=>$('detail').append(node('h3',d.subject),node('pre',d.body)));
  $('detail').scrollIntoView({behavior:'smooth'});
}
function paMessage(role,text){const el=node('div',text);el.className='pa-'+role;$('pa-answer').append(el);$('pa-answer').scrollIntoView({behavior:'smooth',block:'end'});}
try{paHistory=JSON.parse(sessionStorage.getItem('ownerPaHistory')||'[]');}catch{paHistory=[];}
paHistory.forEach(message=>paMessage(message.role,message.content));
function savePaHistory(){try{sessionStorage.setItem('ownerPaHistory',JSON.stringify(paHistory));}catch{}}
$('pa-form').onsubmit=async event=>{event.preventDefault();const question=$('pa-question').value.trim();if(!question)return;$('pa-ask').disabled=true;paMessage('user',question);status('Your PA is reviewing the saved records…');try{const data=await api('/api/owner/assistant',{method:'POST',body:JSON.stringify({question,history:paHistory})}).then(r=>r.json());const text=[data.answer.summary,...data.answer.nextSteps.map(s=>'• '+s),`Based on ${data.coverage.contacts} recent contacts and ${data.coverage.inquiries} recent inquiries.`].join('\n\n');paMessage('assistant',text);const historyText=text.length>1200?text.slice(0,1200)+'…':text;paHistory.push({role:'user',content:question},{role:'assistant',content:historyText});paHistory=paHistory.slice(-8);savePaHistory();$('pa-question').value='';status('');}catch(e){status(e.message,true);}finally{$('pa-ask').disabled=false;}};
$('pa-clear').onclick=()=>{paHistory=[];try{sessionStorage.removeItem('ownerPaHistory');}catch{}$('pa-answer').replaceChildren();status('New conversation started.');};
$('notify-form').onsubmit=async event=>{event.preventDefault();const button=$('notify-save');button.disabled=true;$('notify-status').classList.remove('error');$('notify-status').textContent='Saving…';try{await api('/api/owner/preferences',{method:'POST',body:JSON.stringify({digest:$('notify-digest').checked,chase:$('notify-chase').checked})});$('notify-status').textContent='Notification choices saved.';}catch(e){$('notify-status').textContent=e.message;$('notify-status').classList.add('error');}finally{button.disabled=false;}};
$('digest-now').onclick=async()=>{const button=$('digest-now');button.disabled=true;$('notify-status').classList.remove('error');$('notify-status').textContent='Sending the digest…';try{const data=await api('/api/owner/digest-now',{method:'POST'}).then(r=>r.json());$('notify-status').textContent=data.sent?'Digest sent to your owner email.':data.skipped||'The digest was not sent.';}catch(e){$('notify-status').textContent=e.message;$('notify-status').classList.add('error');}finally{button.disabled=false;}};
$('refresh').onclick=()=>refresh().catch(e=>status(e.message,true));
status('Checking sign-in…');
$('export').onclick=async()=>{try{const r=await api('/api/owner/contacts?format=csv');const url=URL.createObjectURL(await r.blob());const a=node('a','');a.href=url;a.download='legacy-visitor-contacts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status('Contact sheet prepared: up to 10,000 recent visitor records and 10,000 submitted inquiries, with their separate sources and permissions.');}catch(e){status(e.message,true);}};
$('login-form').onsubmit=async event=>{
  event.preventDefault();
  const password=$('owner-password').value, confirm=$('owner-password-confirm')?.value||'', pin=$('owner-pin-setup').value;
  $('sign-in').disabled=true; status('Checking your password…');
  try{
    const r=await fetch('/api/owner/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password,confirm,pin}),credentials:'same-origin',cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(!r.ok) throw Error(data.error||'The password did not match.');
    $('owner-password').value=''; $('owner-password-confirm').value=''; $('owner-pin-setup').value='';
    // Came from the platform console's door: go straight back there.
    if(NEXT){status('Signed in. Opening the platform console…');location.replace(NEXT);return;}
    await refresh();
  }catch(e){status(e.message,true);}finally{$('sign-in').disabled=false;}
};
$('sign-out').onclick=async()=>{try{await fetch('/api/owner/login',{method:'DELETE',credentials:'same-origin',cache:'no-store'});}catch{}showLogin();summary('');$('contacts').replaceChildren();$('inquiries').replaceChildren();$('detail').replaceChildren();$('pa-answer').replaceChildren();paHistory=[];try{sessionStorage.removeItem('ownerPaHistory');}catch{}status('Signed out.');};
try{
  const r=await fetch('/api/owner/login',{credentials:'same-origin',cache:'no-store'});
  if(!r.ok) throw Error('Owner sign-in is not connected on this deployment.');
  const {configured}=await r.json();doorConfigured=Boolean(configured);
  $('sign-in').disabled=false;
  $('owner-pin-row').hidden=Boolean(configured); $('owner-password-confirm-row').hidden=Boolean(configured);
  $('login-note').textContent=configured?'Enter your owner password to open your private records.':'Choose a password. Your owner PIN authorizes this once, then the password is all you need.';
  let leaving=false;
  if(NEXT){try{const a=await fetch('/api/admin/login',{credentials:'same-origin',cache:'no-store'}).then(x=>x.json());if(a.admin){leaving=true;status('Opening the platform console…');location.replace(NEXT);}}catch{}}
  if(!leaving){
    try{await refresh();}catch{status(signedOutNotice(doorConfigured));}
    // The platform owner gets a way back to the console from the workspace header.
    try{const a=await fetch('/api/admin/login',{credentials:'same-origin',cache:'no-store'}).then(x=>x.json());$('console-link').hidden=!a.admin;}catch{}
  }
}catch(e){status(e.message,true);}

function showResearch(data){const out=$('competitor-results');out.replaceChildren();if(data.insight){out.append(node('p',data.insight.summary));for(const [title,items] of [['Published observations',data.insight.observations],['Opportunities to consider',data.insight.opportunities]]){out.append(node('h3',title));for(const item of items)out.append(node('p',`${item.text} (Sources: ${item.sourceIds.join(', ')})`));}out.append(node('p','Unknowns: '+data.insight.unknowns.join(' ')));}for(const source of data.sources){const a=node('a',`${source.id}: ${source.title} — read ${new Date(source.asOf).toLocaleString()}`);a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';out.append(node('p','').appendChild(a).parentNode);}for(const failure of data.failures||[])out.append(node('p',`${failure.url}: ${failure.error||failure.reason||'Could not retrieve this page.'}`));}
$('competitor-form').onsubmit=async event=>{event.preventDefault();$('competitor-run').disabled=true;$('competitor-results').replaceChildren();status('Reading the published sources…');try{const data=await api('/api/owner/competitors',{method:'POST',body:JSON.stringify({urls:$('competitor-urls').value.split(/\n/).map(s=>s.trim()).filter(Boolean)})}).then(r=>r.json());showResearch(data);status('Source review complete.');}catch(e){if(e.data?.sources)showResearch(e.data);status(e.message,true);}finally{$('competitor-run').disabled=false;}};

$("pin-form").onsubmit=async event=>{event.preventDefault();$("pin-save").disabled=true;try{await api("/api/owner/pin",{method:"POST",body:JSON.stringify({pin:$("owner-pin").value,confirm:$("owner-pin-confirm").value})});$("pin-form").reset();$("pin-status").textContent="Owner PIN saved. Phone activation is a separate step.";}catch(e){$("pin-status").textContent=e.message;}finally{$("pin-save").disabled=false;}};
