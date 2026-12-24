import { mountPaymentsPanel } from '../shared/payments-panel.js';
import { nextPath } from './next.js';
import { loadedNotice, signedOutNotice, sectionCounts, markPaidNotice, closeLinkNotice } from './words.js';
import { choicesFor, SNOOZES } from '../../lib/owner-choices.js';
import { renderWork, renderBilling, acceptForm, paymentForm } from './work.js';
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
// A choice that moves money takes a second press: the first turns the button into its
// confirmation for six seconds, and leaving it alone changes nothing.
function confirmAction(label,ask,fn){const b=action(label,fn);const run=b.onclick;let armed=0;b.onclick=async()=>{if(Date.now()<armed){armed=0;b.textContent=label;b.classList.remove('armed');return run();}armed=Date.now()+6000;b.textContent=ask;b.classList.add('armed');setTimeout(()=>{if(armed&&Date.now()>=armed){armed=0;b.textContent=label;b.classList.remove('armed');}},6100);};return b;}
function action(label,fn){const b=node('button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{const said=await fn();if(said&&typeof said==='object')status(said.text,said.error);else status(said||'');}catch(e){status(e.message,true);}finally{b.disabled=false;}};return b;}
// What the owner has done with each item (an outcome such as Done or Cancelled, a pin, a
// snooze, a note), from /api/owner/marks. The choices offered come from lib/owner-choices.js.
let marks=new Map();
// The page's own helpers, for the accepted-quotes part of the page (work.js).
const ctx={api:(...args)=>api(...args),refresh:()=>refresh(),node,action:(...args)=>action(...args),confirmAction:(...args)=>confirmAction(...args),fold:(...args)=>fold(...args),row:()=>row()};
const markOf=(kind,id)=>marks.get(`${kind}:${id}`);
async function choose(kind,id,body){const said=await api('/api/owner/marks',{method:'POST',body:JSON.stringify({kind,id,...body})}).then(r=>r.json());await refresh();if(!$('detail').hidden&&$('detail').dataset.id===id)await detail(id,false).catch(()=>{});return said.text;}
const fold=(label,className)=>{const f=document.createElement('details');f.className=className;f.append(node('summary',label));return f;};
const row=()=>{const r=node('div','');r.className='choice-row';return r;};
const indianaDay=offset=>{const d=new Date(Date.now()+offset*86400000);return d.toLocaleDateString('en-CA',{timeZone:'America/Indiana/Indianapolis'});};
// Splits a list into what is open (pinned first), snoozed, closed and in Trash.
function sortOut(kind,items,idOf=item=>item.id){
  const open=[],snoozed=[],closed=[],trash=[];
  for(const item of items){const m=markOf(kind,idOf(item));if(m?.trash)trash.push(item);else if(m?.mark)closed.push(item);else if(m?.snoozedUntil)snoozed.push(item);else open.push(item);}
  open.sort((x,y)=>Number(Boolean(markOf(kind,idOf(y))?.pinned))-Number(Boolean(markOf(kind,idOf(x))?.pinned)));
  return {open,snoozed,closed,trash};
}
// The choices for one open item: its outcomes behind "Mark as…", and pin, snooze and a
// private note behind "More", so each item shows two buttons on a phone, not twelve.
function controls(kind,item,id){
  const m=markOf(kind,id), els=[];
  const outcomes=choicesFor(kind,item);
  if(outcomes.length){const f=fold('Mark as…','choices'),r=row();outcomes.forEach(choice=>{const go=()=>choose(kind,id,{action:'close',mark:choice.mark});r.append(choice.confirm?confirmAction(choice.label,choice.confirm,go):action(choice.label,go));});f.append(r);els.push(f);}
  const more=fold('More','choices'),r=row();
  r.append(action(m?.pinned?'Unpin':'Pin to top',()=>choose(kind,id,{action:m?.pinned?'unpin':'pin'})));
  SNOOZES.forEach(s=>r.append(action(`Snooze ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}`,()=>choose(kind,id,{action:'snooze',until:s.until}))));
  more.append(r);
  const pickRow=row();const pickLabel=node('label','Or snooze until ');const pick=document.createElement('input');pick.type='date';pick.min=indianaDay(1);pickLabel.append(pick);
  pickRow.append(pickLabel,action('Snooze until that day',()=>pick.value?choose(kind,id,{action:'snooze',until:pick.value}):{text:'Pick a day first, then press Snooze until that day.',error:true}));
  more.append(pickRow);
  const noteLabel=node('label','Private note (only you see it)');const note=document.createElement('textarea');note.rows=2;note.maxLength=1000;note.value=m?.note||'';noteLabel.append(note);
  more.append(noteLabel,action(m?.note?'Save note':'Add note',()=>choose(kind,id,{action:'note',note:note.value})));
  els.push(more);
  return els;
}
// What the owner has added to an open item: its pin and its note.
function marksLine(kind,id){const m=markOf(kind,id);if(!m||(!m.pinned&&!m.note))return null;const p=node('p',[m.pinned?'Pinned':'',m.note?`Your note: ${m.note}`:''].filter(Boolean).join(' · '));p.className='mark-line';return p;}
// Snoozed, Closed and Trash under each section: each says what happened and when, and has one button to undo it.
function folds(container,kind,sorted,describe){
  const add=(label,items,line,button,body)=>{if(!items.length)return;const f=fold(`${label} (${items.length})`,'closed');items.forEach(item=>{const {id,title,extra}=describe(item);const a=node('article','');const said=node('p',[line(markOf(kind,id)),extra].filter(Boolean).join(' · '));said.className='muted';a.append(node('h3',title),said);const m=markOf(kind,id);if(m?.note){const n=node('p',`Your note: ${m.note}`);n.className='mark-line';a.append(n);}a.append(action(button,()=>choose(kind,id,body)));f.append(a);});$(container).append(f);};
  const at=value=>new Date(value).toLocaleString();
  add('Snoozed',sorted.snoozed,m=>`Snoozed until ${at(m.snoozedUntil)}`,'Wake now',{action:'wake'});
  add('Closed',sorted.closed,m=>`${m.said} · ${at(m.markedAt)}`,'Reopen',{action:'reopen'});
  add('Trash',sorted.trash,m=>`Moved to Trash · ${at(m.markedAt)}`,'Restore',{action:'reopen'});
}
const emptyLine=(container,all,open,none,label)=>{if(!all.length)$(container).append(node('p',none));else if(!open.length)$(container).append(node('p',`No open ${label}. The rest are below.`));};
// One box finds an item in every list by its name, company, words or note. It searches the
// Snoozed, Closed and Trash folds too, and opens the ones that hold a match.
const finder=(()=>{const wrap=node('div','');wrap.className='finder';const label=node('label','Find an item');const input=document.createElement('input');input.type='search';input.id='find';input.autocomplete='off';input.placeholder='Name, company, job, document or note';label.htmlFor='find';const said=node('p','');said.className='muted';said.setAttribute('role','status');wrap.append(label,input,said);return {wrap,input,said};})();
$('jump').after(finder.wrap);
function applyFind(){
  const words=finder.input.value.trim(), q=words.toLowerCase();let shown=0;
  for(const id of ['inquiries','quote-records','quote-work','jobs','documents','invoices','activity','contacts']){
    const list=$(id);if(!list)continue;
    list.querySelectorAll('article').forEach(a=>{const text=[...a.querySelectorAll(':scope > h3, :scope > p')].map(el=>el.textContent).join(' ').toLowerCase();const hit=!q||text.includes(q);a.hidden=!hit;if(hit&&q)shown++;});
    list.querySelectorAll('details.closed').forEach(f=>{if(q)f.open=[...f.querySelectorAll('article')].some(a=>!a.hidden);});
  }
  finder.said.textContent=!q?'':shown?`${shown} matching item${shown===1?'':'s'}. Clear the box to see everything.`:`Nothing matches "${words}". Snoozed, closed and Trash items were searched too.`;
}
finder.input.oninput=applyFind;
async function refresh(){
  status('Loading your private records…');
  const keys=['contacts','inquiries','jobs','documents','invoices','status','preferences','activity','marks','work'];
  const paths={contacts:'/api/owner/contacts',inquiries:'/api/owner/inquiries',jobs:'/api/owner/jobs',documents:'/api/owner/documents',invoices:'/api/owner/invoices',status:'/api/owner/status',preferences:'/api/owner/preferences',activity:'/api/owner/activity',marks:'/api/owner/marks',work:'/api/owner/quote-work'};
  const results=await Promise.allSettled(keys.map(key=>api(paths[key]).then(r=>r.json())));
  const data={}, failed=[];
  results.forEach((result,index)=>{const key=keys[index];if(result.status==='fulfilled')data[key]=result.value;else failed.push(key);});
  const unauthorized=results.some(result=>result.status==='rejected'&&String(result.reason?.message||'').includes('owner password'));
  if(!unauthorized){$('login').hidden=true;$('workspace').hidden=false;if(!$('payments').dataset.mounted){$('payments').dataset.mounted='1';mountPaymentsPanel($('payments'),{endpoint:'/api/owner/payments'});}}
  marks=new Map((data.marks?.marks||[]).map(mark=>[`${mark.kind}:${mark.id}`,mark]));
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
    const all=data.inquiries.inquiries, sorted=sortOut('inquiry',all), name=inquiry=>`${inquiry.name}${inquiry.company?' · '+inquiry.company:''}`;
    emptyLine('inquiries',all,sorted.open,'No inquiries received yet.','inquiries');
    sorted.open.forEach(inquiry=>{const a=node('article','');const from=node('p',`Came from: ${sourceLine(inquiry.source)}`);from.className='muted';const buttons=node('div','');buttons.className='item-actions';buttons.append(action('Review inquiry',()=>detail(inquiry.id)),...controls('inquiry',inquiry,inquiry.id));a.append(node('h3',name(inquiry)),node('p',inquiry.message.slice(0,250)),from);const line=marksLine('inquiry',inquiry.id);if(line)a.append(line);a.append(buttons);$('inquiries').append(a);});
    folds('inquiries','inquiry',sorted,inquiry=>({id:inquiry.id,title:name(inquiry),extra:inquiry.message.slice(0,90)}));
    // Quotes the owner sent are kept apart from what visitors submitted, and each one
    // still opens the same view, where a follow-up draft is prepared and reopened.
    const quotes=data.inquiries.quotes||[], qs=sortOut('quote',quotes), qname=quote=>`${quote.name||quote.email}${quote.company?' · '+quote.company:''}`;
    $('quote-records').replaceChildren();
    emptyLine('quote-records',quotes,qs.open,'No quotes sent yet.','quotes');
    qs.open.forEach(quote=>{const a=node('article','');const buttons=node('div','');buttons.className='item-actions';buttons.append(action('Open quote follow-up',()=>detail(quote.id)),...controls('quote',quote,quote.id));a.append(node('h3',qname(quote)),node('p',quote.message.slice(0,250)));const line=marksLine('quote',quote.id);if(line)a.append(line);a.append(buttons);$('quote-records').append(a);});
    folds('quote-records','quote',qs,quote=>({id:quote.id,title:qname(quote),extra:quote.message.slice(0,90)}));
  } else {fail('inquiries','Inquiries');fail('quote-records','Sent quotes');}
  if(data.jobs){
    $('jobs').replaceChildren();
    const sorted=sortOut('job',data.jobs.jobs,job=>job.jobId);
    emptyLine('jobs',data.jobs.jobs,sorted.open,'No jobs yet.','jobs');
    sorted.open.forEach(job=>{
      const a=node('article','');
      a.append(node('h3',`${job.customer} · ${job.jobId}`),node('p',`${job.status==='draft'?'draft from an accepted quote: schedule it under Accepted quotes':job.status.replace('_',' ')}${job.service?' · '+job.service:''}${job.technician?' · '+job.technician:''}${job.source?' · '+job.source:''}`));
      // When the job is, in Indiana time whatever device the owner is on.
      const when=job.scheduledAt?new Date(job.scheduledAt):null;
      const time=opts=>when.toLocaleString('en-US',{timeZone:'America/Indiana/Indianapolis',...opts});
      a.append(node('p',when&&!Number.isNaN(when.getTime())?`${time({weekday:'long',month:'long',day:'numeric'})} at ${time({hour:'numeric',minute:'2-digit',timeZoneName:'short'})} (Indiana time)`:'Time not set'));
      if(job.notes){const notes=node('p',`Notes: ${job.notes}`);notes.className='muted';a.append(notes);}
      const line=marksLine('job',job.jobId);if(line)a.append(line);
      // Opens the job page (the one the technician uses). The session is checked again when it is followed.
      const links=node('div','');links.className='item-actions';
      const open=node('a','Open job');open.href=`/api/owner/jobs?open=${encodeURIComponent(job.jobId)}`;open.target='_blank';open.rel='noopener noreferrer';links.append(open);
      // Reschedule and reassign live on the dispatch board, which checks the technician's day.
      if(!['done','cancelled'].includes(job.status)){const board=node('a','Reschedule or reassign');board.href='/owner/dispatch/';links.append(board);}
      links.append(...controls('job',job,job.jobId));
      a.append(links);
      // Before and after photos kept with the job (PR 74).
      const kept=job.photos;if(kept&&(kept.required||kept.before||kept.after)){const photos=node('p',kept.before||kept.after?`Photos kept with the job: ${kept.before} before, ${kept.after} after.`:'Photos: none yet. A before and an after photo are part of this job.');photos.className='muted';a.append(photos);}
      $('jobs').append(a);
    });
    folds('jobs','job',sorted,job=>({id:job.jobId,title:`${job.customer} · ${job.jobId}`,extra:job.service||''}));
  } else fail('jobs','Jobs');
  // Accepted quotes: the billing sentence, then each quote's drafted job and invoices.
  const acceptedQuotes=new Set((data.work?.accepted||[]).map(quote=>quote.quote));
  if(data.work){renderBilling(ctx,$('billing'),data.work);const n=renderWork(ctx,$('quote-work'),data.work,data.documents?.documents||[]);$('count-quote-work').textContent=n?String(n):'';}
  else fail('quote-work','Accepted quotes');
  if(data.documents){
    $('documents').replaceChildren();
    const sorted=sortOut('document',data.documents.documents), title=doc=>`${doc.title} · ${doc.kind.replaceAll('_',' ')}`;
    emptyLine('documents',data.documents.documents,sorted.open,'No documents yet.','documents');
    sorted.open.forEach(doc=>{
      const a=node('article','');
      a.append(node('h3',title(doc)),node('p',`${doc.status}${doc.recipient?' · '+doc.recipient:''}${doc.reference?' · '+doc.reference:''}`));
      const line=marksLine('document',doc.id);if(line)a.append(line);
      const links=node('div','');links.className='item-actions';
      for(const [label,url] of [['Open review',doc.reviewUrl],['Download PDF',doc.pdfUrl],['Sign-off page',doc.signoffUrl],['Signed PDF',doc.signedPdfUrl]]){
        if(!url)continue;const l=node('a',label);l.href=url;l.target='_blank';l.rel='noopener noreferrer';links.append(l);
      }
      links.append(...controls('document',doc,doc.id));
      a.append(links);
      // A sent quote the customer said yes to some other way: accept it here to draft the work.
      if(doc.kind==='quote'&&['sent','signed'].includes(doc.status)&&data.work&&!acceptedQuotes.has(doc.id))a.append(acceptForm(ctx,doc));
      $('documents').append(a);
    });
    folds('documents','document',sorted,doc=>({id:doc.id,title:title(doc),extra:doc.recipient||''}));
  } else fail('documents','Documents');
  if(data.invoices){
    const sorted=sortOut('invoice',data.invoices.invoices,invoice=>invoice.documentId);
    const openInvoices=sorted.open.filter(invoice=>invoice.status==='open');
    const closedInvoices=sorted.open.filter(invoice=>invoice.status!=='open').slice(0,5);
    $('invoices').replaceChildren();
    if(!openInvoices.length)$('invoices').append(node('p','No open invoices.'));
    openInvoices.forEach(invoice=>{
      const a=node('article','');
      const late=invoice.daysLate>0?` · ${invoice.daysLate} day${invoice.daysLate===1?'':'s'} late`:'';
      const part=invoice.paidCents>0?` · $${(invoice.paidCents/100).toFixed(2)} paid so far, $${(invoice.owedCents/100).toFixed(2)} owed`:'';
      a.append(node('h3',`${invoice.title} · ${invoice.recipient||'No customer email'}`),node('p',`$${(invoice.amountCents/100).toFixed(2)}${part} · due ${invoice.dueDate}${late}`));
      const actions=node('div','');actions.className='item-actions';
      const link=node('a','Open customer reminder');link.href=invoice.reminderUrl;link.target='_blank';link.rel='noopener noreferrer';actions.append(link);
      if(invoice.documentUrl){const pdf=node('a','Download invoice');pdf.href=invoice.documentUrl;pdf.target='_blank';pdf.rel='noopener noreferrer';actions.append(pdf);}
      actions.append(confirmAction('Mark paid',`Press again: ${invoice.title} paid in full`,async()=>{const result=await api('/api/owner/invoices',{method:'POST',body:JSON.stringify({document_id:invoice.documentId})}).then(r=>r.json());await refresh();return markPaidNotice(invoice.title,result);}),...controls('invoice',invoice,invoice.documentId));
      const line=marksLine('invoice',invoice.documentId);if(line)a.append(line);
      a.append(actions,paymentForm(ctx,invoice));$('invoices').append(a);
    });
    if(closedInvoices.length){
      $('invoices').append(node('h3','Recently closed'));
      closedInvoices.forEach(invoice=>{
        const a=node('article','');
        a.append(node('h3',`${invoice.title} · ${invoice.recipient||'No customer email'}`),node('p',`$${(invoice.amountCents/100).toFixed(2)} · ${invoice.status}${invoice.paidAt?' · paid '+new Date(invoice.paidAt).toLocaleDateString():''} · due ${invoice.dueDate}`));
        const links=node('div','');links.className='item-actions';
        if(invoice.documentUrl){const l=node('a','Download invoice');l.href=invoice.documentUrl;l.target='_blank';l.rel='noopener noreferrer';links.append(l);}
        // Paid by hand while Stripe was unreachable: the link the customer holds still works until it is closed.
        if(invoice.payLinkOpen){a.append(node('p','The Stripe pay link for this invoice is still open.'));links.append(action('Close the pay link',async()=>{let result;try{result=await api('/api/owner/invoices',{method:'POST',body:JSON.stringify({document_id:invoice.documentId})}).then(r=>r.json());}catch(e){if(e.data?.warning)return closeLinkNotice(invoice.title,e.data);throw e;}await refresh();return closeLinkNotice(invoice.title,result);}));}
        links.append(...controls('invoice',invoice,invoice.documentId));
        a.append(links);$('invoices').append(a);
      });
    }
    folds('invoices','invoice',sorted,invoice=>({id:invoice.documentId,title:`${invoice.title} · ${invoice.recipient||'No customer email'}`,extra:`$${(invoice.amountCents/100).toFixed(2)}`}));
  } else fail('invoices','Invoices');
  if(data.activity){
    $('activity').replaceChildren();
    // Calls, bookings and reviews each take the owner's own outcome (handled, spam, no-show,
    // resolved, hidden), a pin, a snooze and a note. None of these contacts anyone.
    const block=(title,kind,items,idOf,render)=>{$('activity').append(node('h3',title));const sorted=sortOut(kind,items,item=>String(idOf(item)));if(!items.length)$('activity').append(node('p',`No ${title.toLowerCase()}.`));else if(!sorted.open.length)$('activity').append(node('p',`No open ${title.toLowerCase()}. The rest are below.`));
      sorted.open.forEach(item=>{const id=String(idOf(item));const a=node('article','');a.append(node('p',render(item)));const line=marksLine(kind,id);if(line)a.append(line);const box=node('div','');box.className='item-actions';box.append(...controls(kind,item,id));a.append(box);$('activity').append(a);});
      folds('activity',kind,sorted,item=>({id:String(idOf(item)),title:render(item).slice(0,80)}));};
    block('Calls & messages','call',data.activity.calls,c=>c.id,c=>`${c.visitor_name||c.contact||'Caller'} · ${c.channel} · ${c.kind.replaceAll('_',' ')} · ${new Date(c.created_at).toLocaleString()}${c.summary?' — '+c.summary:''}`);
    block('Bookings','booking',data.activity.bookings,b=>b.request_id,b=>`${new Date(b.starts_at).toLocaleString()} – ${new Date(b.ends_at).toLocaleTimeString()} · ${b.status}`);
    block('Reviews','review',data.activity.reviews,r=>r.id,r=>`${r.customer_name} · ${r.status}${r.rating?' · '+r.rating+'/5':''}${r.feedback?' — '+r.feedback:''}`);
    // A planned follow-up email can be stopped before it is sent, and a stopped one reopened as a draft.
    $('activity').append(node('h3','Follow-ups'));
    if(!data.activity.followups.length)$('activity').append(node('p','No follow-ups.'));
    data.activity.followups.forEach(f=>{const a=node('article','');a.append(node('p',`${f.name||f.email||'Inquiry'} · step ${f.step} · ${f.status==='cancelled'?'stopped':f.status==='held'?`not sent, because ${f.stop_reason||'the quote was already answered'}`:f.status} · due ${new Date(f.due_at).toLocaleString()} — ${f.subject}`));
      const stop=choicesFor('followup',f)[0], held=markOf('followup',f.id);
      if(stop)a.append(action(stop.label,()=>choose('followup',f.id,{action:'close',mark:stop.mark})));
      else if((held?.mark==='stopped'&&f.status==='cancelled')||f.status==='held')a.append(action('Reopen as a draft',()=>choose('followup',f.id,{action:'reopen'})));
      $('activity').append(a);});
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
  const closed=(kind,id)=>{const m=markOf(kind,id);return Boolean(m?.mark||m?.snoozedUntil);};
  const notice=loadedNotice(data,failed,closed);summary(notice.text,notice.error);status('');
  applyFind();
  for(const [key,count] of Object.entries(sectionCounts(data,closed))){const badge=$('count-'+key);if(badge)badge.textContent=count?String(count):'';}
}
async function detail(id,scroll=true){
  const {inquiry}=await api(`/api/owner/inquiries?id=${encodeURIComponent(id)}`).then(r=>r.json());
  $('detail').hidden=false;$('detail').dataset.id=id;$('detail').replaceChildren(node('h2',inquiry.name||'Quote you sent'),node('p',inquiry.email),node('p',`Came from: ${sourceLine(inquiry.source)}${inquiry.source?.referrer?` · linked from ${inquiry.source.referrer}`:''}`),node('pre',inquiry.message),node('h3','Recorded consent'));
  if(!inquiry.consent.length)$('detail').append(node('p','None. You sent this quote; the customer did not submit an inquiry, so no email or marketing choice is on record.'));
  const kind=inquiry.consent.length?'inquiry':'quote', mark=markOf(kind,id);
  if(mark?.mark){const said=node('p',`Closed: ${mark.said} · ${new Date(mark.markedAt).toLocaleString()}`);said.className='muted';$('detail').append(said,action(mark.trash?'Restore':'Reopen',()=>choose(kind,id,{action:'reopen'})));}
  else{const box=node('div','');box.className='item-actions';box.append(...controls(kind,inquiry,id));$('detail').append(box);}
  inquiry.consent.forEach(c=>$('detail').append(node('p',`${c.purpose}: ${c.choice} · ${new Date(c.created_at).toLocaleString()} · ${c.notice_text}`)));
  $('detail').append(action('Prepare a reply draft',async()=>{status('Preparing a draft; no email will be sent.');const {draft}=await api('/api/owner/follow-up',{method:'POST',body:JSON.stringify({inquiryId:id,instructions:''})}).then(r=>r.json());const saved=node('p','Saved as a draft. Nothing has been sent.');$('detail').append(node('h3',draft.subject),node('pre',draft.body),saved);saved.scrollIntoView({behavior:'smooth',block:'nearest'});return `Reply draft saved for ${inquiry.name}: "${draft.subject}". Nothing has been sent.`;}));
  inquiry.drafts.forEach(d=>$('detail').append(node('h3',d.subject),node('pre',d.body)));
  if(scroll)$('detail').scrollIntoView({behavior:'smooth'});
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
// The live phone line, read through the server's own SignalWire token. Read only.
(()=>{const box=node('div','');box.className='phone-line';const head=node('h3','Your phone line');const said=node('p','See what answers your business number on SignalWire, the agents and scripts set up there, and the latest calls. This only reads; nothing on SignalWire changes.');said.className='muted';const out=node('pre','');out.hidden=true;
  const show=async post=>{const data=await api('/api/owner/phone-line',post?{method:'POST',body:'{}'}:{}).then(r=>r.json());out.textContent=data.text;out.hidden=false;const r=data.report, failed=!r.configured||[r.line,r.resources,r.calls].some(part=>part&&part.error);if(failed)return {text:`Part of the phone line could not be read; the reason is in the report below.${post?' '+data.said:''}`,error:true};return post?data.said:'Phone line read. Nothing on SignalWire was changed.';};
  const buttons=node('div','');buttons.className='item-actions';buttons.append(action('Show the phone line',()=>show(false)),action('Email it to me',()=>show(true)));
  box.append(head,said,buttons,out);$('updates').after(box);})();
status('Checking sign-in…');
$('export').onclick=async()=>{try{const r=await api('/api/owner/contacts?format=csv');const url=URL.createObjectURL(await r.blob());const a=node('a','');a.href=url;a.download='legacy-visitor-contacts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status('Contact sheet prepared: up to 10,000 recent visitor records and 10,000 submitted inquiries, with their separate sources and permissions.');}catch(e){status(e.message,true);}};
async function showConsoleLink(){try{const a=await fetch('/api/admin/login',{credentials:'same-origin',cache:'no-store'}).then(x=>x.json());$('console-link').hidden=!a.admin;}catch{}}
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
    // The console link is checked again here: the check on page load ran before sign-in.
    await showConsoleLink();
  }catch(e){status(e.message,true);}finally{$('sign-in').disabled=false;}
};
$('sign-out').onclick=async()=>{try{await fetch('/api/owner/login',{method:'DELETE',credentials:'same-origin',cache:'no-store'});}catch{}showLogin();$('console-link').hidden=true;summary('');$('contacts').replaceChildren();$('inquiries').replaceChildren();$('detail').replaceChildren();$('pa-answer').replaceChildren();paHistory=[];try{sessionStorage.removeItem('ownerPaHistory');}catch{}status('Signed out.');};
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
    await showConsoleLink();
  }
}catch(e){status(e.message,true);}

function showResearch(data){const out=$('competitor-results');out.replaceChildren();if(data.insight){out.append(node('p',data.insight.summary));for(const [title,items] of [['Published observations',data.insight.observations],['Opportunities to consider',data.insight.opportunities]]){out.append(node('h3',title));for(const item of items)out.append(node('p',`${item.text} (Sources: ${item.sourceIds.join(', ')})`));}out.append(node('p','Unknowns: '+data.insight.unknowns.join(' ')));}for(const source of data.sources){const a=node('a',`${source.id}: ${source.title} — read ${new Date(source.asOf).toLocaleString()}`);a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';out.append(node('p','').appendChild(a).parentNode);}for(const failure of data.failures||[])out.append(node('p',`${failure.url}: ${failure.error||failure.reason||'Could not retrieve this page.'}`));}
$('competitor-form').onsubmit=async event=>{event.preventDefault();$('competitor-run').disabled=true;$('competitor-results').replaceChildren();status('Reading the published sources…');try{const data=await api('/api/owner/competitors',{method:'POST',body:JSON.stringify({urls:$('competitor-urls').value.split(/\n/).map(s=>s.trim()).filter(Boolean)})}).then(r=>r.json());showResearch(data);status('Source review complete.');}catch(e){if(e.data?.sources)showResearch(e.data);status(e.message,true);}finally{$('competitor-run').disabled=false;}};

$("pin-form").onsubmit=async event=>{event.preventDefault();$("pin-save").disabled=true;try{await api("/api/owner/pin",{method:"POST",body:JSON.stringify({pin:$("owner-pin").value,confirm:$("owner-pin-confirm").value})});$("pin-form").reset();$("pin-status").textContent="Owner PIN saved. Phone activation is a separate step.";}catch(e){$("pin-status").textContent=e.message;}finally{$("pin-save").disabled=false;}};
