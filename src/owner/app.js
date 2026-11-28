const $=id=>document.getElementById(id);
const node=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;return el;};
let auth;
let paHistory=[];
function status(text,error=false){$('status').textContent=text;$('status').classList.toggle('error',error);}
function showLogin(){ $('workspace').hidden=true; $('login').hidden=false; }
// The door is a password and an HttpOnly cookie now. No provider, no redirect, and the
// browser attaches the cookie on its own, so nothing here handles a token.
async function api(path,options={}){
  const r=await fetch(path,{...options,headers:{Accept:'application/json',...(options.body?{'Content-Type':'application/json'}:{})},cache:'no-store'});
  if(r.status===401){ showLogin(); throw Object.assign(Error('Enter your owner password to open your workspace.'),{data:{}}); }
  if(!r.ok){let data;try{data=await r.json();}catch{}throw Object.assign(Error(data?.error||'The request could not be completed.'),{data});}
  return r;
}
function action(label,fn){const b=node('button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn();status('');}catch(e){status(e.message,true);}finally{b.disabled=false;}};return b;}
async function refresh(){
  status('Loading your private records…');
  const [c,i,j,docs,inv,st,act]=await Promise.all([api('/api/owner/contacts').then(r=>r.json()),api('/api/owner/inquiries').then(r=>r.json()),api('/api/owner/jobs').then(r=>r.json()),api('/api/owner/documents').then(r=>r.json()),api('/api/owner/invoices').then(r=>r.json()),api('/api/owner/status').then(r=>r.json()),api('/api/owner/activity').then(r=>r.json())]);
  $('login').hidden=true;$('workspace').hidden=false;
  $('contacts').replaceChildren();
  if(!c.contacts.length)$('contacts').append(node('p','No identifying visitor details have been saved yet.'));
  c.contacts.forEach(contact=>{
    const a=node('article',''); const primary=contact.identifiers.find(x=>x.kind==='name')||contact.identifiers.find(x=>x.kind==='company')||contact.identifiers[0];
    a.append(node('h3',primary.value));
    contact.identifiers.forEach(x=>a.append(node('p',`${x.kind}: ${x.value}`)));
    const context=node('p',`Last seen ${new Date(contact.lastSeen).toLocaleString()} · ${contact.pages.join(', ')}`);context.className='muted';a.append(context);
    if(contact.ipAddresses.length)a.append(node('p',`IP context: ${contact.ipAddresses.join(', ')}`));
    a.append(node('p',`Permission signals at last capture: inquiry reply ${contact.signals.inquiryReply?'checked':'not checked'}; marketing ${contact.signals.marketing?'checked':'not checked'}. A checked box in a draft is not a submitted request.`));
    a.append(action('See sources',async()=>{const data=await api(`/api/owner/contacts?evidence=${encodeURIComponent(contact.visitorId)}`).then(r=>r.json());$('detail').hidden=false;$('detail').replaceChildren(node('h2',`Sources for ${primary.value}`));data.evidence.forEach(e=>$('detail').append(node('p',`${new Date(e.created_at).toLocaleString()} · ${e.page} · ${e.field_name}: ${e.identifiers.map(x=>`${x.kind}=${x.value}`).join('; ')}`)));$('detail').scrollIntoView({behavior:'smooth'});}));
    $('contacts').append(a);
  });
  $('inquiries').replaceChildren();
  if(!i.inquiries.length)$('inquiries').append(node('p','No inquiries received yet.'));
  i.inquiries.forEach(inquiry=>{const a=node('article','');a.append(node('h3',`${inquiry.name}${inquiry.company?' · '+inquiry.company:''}`),node('p',inquiry.message.slice(0,250)),action('Review inquiry',()=>detail(inquiry.id)));$('inquiries').append(a);});
  $('jobs').replaceChildren();
  if(!j.jobs.length)$('jobs').append(node('p','No jobs yet.'));
  j.jobs.forEach(job=>{const a=node('article','');a.append(node('h3',`${job.customer} · ${job.jobId}`),node('p',`${job.status.replace('_',' ')}${job.service?' · '+job.service:''}${job.technician?' · '+job.technician:''}${job.source?' · '+job.source:''}`));$('jobs').append(a);});
  $('documents').replaceChildren();
  if(!docs.documents.length)$('documents').append(node('p','No documents yet.'));
  docs.documents.forEach(doc=>{
    const a=node('article','');
    a.append(node('h3',`${doc.title} · ${doc.kind.replaceAll('_',' ')}`),node('p',`${doc.status}${doc.recipient?' · '+doc.recipient:''}${doc.reference?' · '+doc.reference:''}`));
    const links=node('p','');links.className='invoice-actions';
    for(const [label,url] of [['Open review',doc.reviewUrl],['Download PDF',doc.pdfUrl],['Sign-off page',doc.signoffUrl],['Signed PDF',doc.signedPdfUrl]]){
      if(!url)continue;const l=node('a',label);l.href=url;l.target='_blank';l.rel='noopener noreferrer';links.append(l);
    }
    a.append(links);$('documents').append(a);
  });
  $('invoices').replaceChildren();
  if(!inv.invoices.length)$('invoices').append(node('p','No open invoices.'));
  inv.invoices.forEach(invoice=>{
    const a=node('article','');
    const late=invoice.daysLate>0?` · ${invoice.daysLate} day${invoice.daysLate===1?'':'s'} late`:'';
    a.append(node('h3',`${invoice.title} · ${invoice.recipient||'No customer email'}`),node('p',`$${(invoice.amountCents/100).toFixed(2)} · due ${invoice.dueDate}${late}`));
    const actions=node('p','');actions.className='invoice-actions';
    const link=node('a','Open customer reminder');link.href=invoice.reminderUrl;link.target='_blank';link.rel='noopener noreferrer';actions.append(link);
    actions.append(action('Mark paid',async()=>{await api('/api/owner/invoices',{method:'POST',body:JSON.stringify({document_id:invoice.documentId})});await refresh();}));
    a.append(actions);$('invoices').append(a);
  });
  $('activity').replaceChildren();
  const block=(title,items,render)=>{$('activity').append(node('h3',title));if(!items.length)$('activity').append(node('p',`No ${title.toLowerCase()}.`));items.forEach(item=>{const a=node('article','');a.append(node('p',render(item)));$('activity').append(a);});};
  block('Calls & messages',act.calls,c=>`${c.visitor_name||c.contact||'Caller'} · ${c.channel} · ${c.kind.replaceAll('_',' ')} · ${new Date(c.created_at).toLocaleString()}${c.summary?' — '+c.summary:''}`);
  block('Bookings',act.bookings,b=>`${new Date(b.starts_at).toLocaleString()} – ${new Date(b.ends_at).toLocaleTimeString()} · ${b.status}`);
  block('Reviews',act.reviews,r=>`${r.customer_name} · ${r.status}${r.rating?' · '+r.rating+'/5':''}${r.feedback?' — '+r.feedback:''}`);
  block('Follow-ups',act.followups,f=>`${f.name||f.email||'Inquiry'} · step ${f.step} · ${f.status} · due ${new Date(f.due_at).toLocaleString()} — ${f.subject}`);
  $('updates').replaceChildren();
  $('updates').append(node('p',`Daily update: noon and 6:00 pm, ${st.digest.timezone} (email only).`));
  $('updates').append(node('p',st.assistant.conversationsConnected?`Assistant conversations: connected through ${st.assistant.keyName}.`:'Assistant conversations: not connected. Add the ElevenLabs key and agent ID in Vercel.'));
  $('updates').append(node('p',`PA model: ${st.assistant.model}.`));
  status(`Loaded ${c.contacts.length} recent visitor contacts, ${i.inquiries.length} recent inquiries, ${j.jobs.length} jobs, ${docs.documents.length} recent documents, and ${inv.invoices.length} open invoices.`);
}
async function detail(id){
  const {inquiry}=await api(`/api/owner/inquiries?id=${encodeURIComponent(id)}`).then(r=>r.json());
  $('detail').hidden=false;$('detail').replaceChildren(node('h2',inquiry.name),node('p',inquiry.email),node('pre',inquiry.message),node('h3','Recorded consent'));
  inquiry.consent.forEach(c=>$('detail').append(node('p',`${c.purpose}: ${c.choice} · ${new Date(c.created_at).toLocaleString()} · ${c.notice_text}`)));
  $('detail').append(action('Prepare a reply draft',async()=>{status('Preparing a draft; no email will be sent.');const {draft}=await api('/api/owner/follow-up',{method:'POST',body:JSON.stringify({inquiryId:id,instructions:''})}).then(r=>r.json());$('detail').append(node('h3',draft.subject),node('pre',draft.body),node('p','Saved as a draft. Nothing has been sent.'));}));
  inquiry.drafts.forEach(d=>$('detail').append(node('h3',d.subject),node('pre',d.body)));
  $('detail').scrollIntoView({behavior:'smooth'});
}
function paMessage(role,text){const el=node('div',text);el.className='pa-'+role;$('pa-answer').append(el);$('pa-answer').scrollIntoView({behavior:'smooth',block:'end'});}
$('pa-form').onsubmit=async event=>{event.preventDefault();const question=$('pa-question').value.trim();if(!question)return;$('pa-ask').disabled=true;paMessage('user',question);status('Your PA is reviewing the saved records…');try{const data=await api('/api/owner/assistant',{method:'POST',body:JSON.stringify({question,history:paHistory})}).then(r=>r.json());const text=[data.answer.summary,...data.answer.nextSteps.map(s=>'• '+s),`Based on ${data.coverage.contacts} recent contacts and ${data.coverage.inquiries} recent inquiries.`].join('\n\n');paMessage('assistant',text);const historyText=text.length>1200?text.slice(0,1200)+'…':text;paHistory.push({role:'user',content:question},{role:'assistant',content:historyText});paHistory=paHistory.slice(-8);$('pa-question').value='';status('');}catch(e){status(e.message,true);}finally{$('pa-ask').disabled=false;}};
$('pa-clear').onclick=()=>{paHistory=[];$('pa-answer').replaceChildren();status('New conversation started.');};
$('refresh').onclick=()=>refresh().catch(e=>status(e.message,true));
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
    await refresh();
  }catch(e){status(e.message,true);}finally{$('sign-in').disabled=false;}
};
$('sign-out').onclick=async()=>{try{await fetch('/api/owner/login',{method:'DELETE',credentials:'same-origin',cache:'no-store'});}catch{}showLogin();$('contacts').replaceChildren();$('inquiries').replaceChildren();$('detail').replaceChildren();$('pa-answer').replaceChildren();paHistory=[];status('Signed out.');};
try{
  const r=await fetch('/api/owner/login',{credentials:'same-origin',cache:'no-store'});
  if(!r.ok) throw Error('Owner sign-in is not connected on this deployment.');
  const {configured}=await r.json();
  $('sign-in').disabled=false;
  $('owner-pin-row').hidden=Boolean(configured); $('owner-password-confirm-row').hidden=Boolean(configured);
  $('login-note').textContent=configured?'Enter your owner password to open your private records.':'Choose a password. Your owner PIN authorizes this once, then the password is all you need.';
  try{await refresh();}catch{status(configured?'Enter your owner password to open your workspace.':'Choose your owner password to open the workspace.');}
}catch(e){status(e.message,true);}

function showResearch(data){const out=$('competitor-results');out.replaceChildren();if(data.insight){out.append(node('p',data.insight.summary));for(const [title,items] of [['Published observations',data.insight.observations],['Opportunities to consider',data.insight.opportunities]]){out.append(node('h3',title));for(const item of items)out.append(node('p',`${item.text} (Sources: ${item.sourceIds.join(', ')})`));}out.append(node('p','Unknowns: '+data.insight.unknowns.join(' ')));}for(const source of data.sources){const a=node('a',`${source.id}: ${source.title} — read ${new Date(source.asOf).toLocaleString()}`);a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';out.append(node('p','').appendChild(a).parentNode);}for(const failure of data.failures||[])out.append(node('p',`${failure.url}: ${failure.error||failure.reason||'Could not retrieve this page.'}`));}
$('competitor-form').onsubmit=async event=>{event.preventDefault();$('competitor-run').disabled=true;$('competitor-results').replaceChildren();status('Reading the published sources…');try{const data=await api('/api/owner/competitors',{method:'POST',body:JSON.stringify({urls:$('competitor-urls').value.split(/\n/).map(s=>s.trim()).filter(Boolean)})}).then(r=>r.json());showResearch(data);status('Source review complete.');}catch(e){if(e.data?.sources)showResearch(e.data);status(e.message,true);}finally{$('competitor-run').disabled=false;}};

$("pin-form").onsubmit=async event=>{event.preventDefault();$("pin-save").disabled=true;try{await api("/api/owner/pin",{method:"POST",body:JSON.stringify({pin:$("owner-pin").value,confirm:$("owner-pin-confirm").value})});$("pin-form").reset();$("pin-status").textContent="Owner PIN saved. Phone activation is a separate step.";}catch(e){$("pin-status").textContent=e.message;}finally{$("pin-save").disabled=false;}};
