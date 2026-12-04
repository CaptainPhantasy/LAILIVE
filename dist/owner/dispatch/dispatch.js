// The owner's dispatch board: jobs, who should take each one and why, and the crew list.
// Everything it shows comes from /api/owner/dispatch; nothing is decided in the browser.
const $ = id => document.getElementById(id);
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const ICONS = {
  pin: 'M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z M12 12.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z M12 7.5V12l3 2',
  tool: 'M14.5 6.5a4 4 0 0 0-5.2 5.2L4 17l3 3 5.3-5.3a4 4 0 0 0 5.2-5.2l-2.6 2.6-2.4-.6-.6-2.4 2.6-2.6Z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M4.5 20a7.5 7.5 0 0 1 15 0',
  alert: 'M12 4 3 19h18L12 4Z M12 10v4 M12 16.8v.2',
};
const SVG = 'http://www.w3.org/2000/svg';
const icon = name => { const svg = document.createElementNS(SVG, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); const path = document.createElementNS(SVG, 'path'); path.setAttribute('d', ICONS[name]); svg.append(path); return svg; };

let board = null, chosen = '', saidTimer;
const phone = window.matchMedia('(max-width: 699px)');

function said(text, error = false) {
  const node = $('said'); clearTimeout(saidTimer); node.textContent = text; node.classList.toggle('error', error);
  if (text && !error) saidTimer = setTimeout(() => { node.textContent = ''; }, 8000);
}
async function call(body) {
  const response = await fetch('/api/owner/dispatch', body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { headers: { Accept: 'application/json' }, cache: 'no-store' });
  let data = {}; try { data = await response.json(); } catch { /* an empty answer is handled below */ }
  if (response.status === 401) { showDoor(); throw Object.assign(new Error('Sign in to open dispatch.'), { door: true }); }
  if (!response.ok) throw Object.assign(new Error(data.error || 'That could not be done. Nothing was changed.'), { data });
  return data;
}
function showDoor() { $('board').hidden = true; $('door').hidden = false; $('door-password').focus(); }

function reasonRow(text) {
  const bad = /^(busy then|does not have|distance unknown)/.test(text);
  const kind = /miles|distance/.test(text) ? 'pin' : /free|busy|time/.test(text) ? 'clock' : 'tool';
  const row = el('li', undefined, `reason${bad ? ' bad' : ''}`); row.append(icon(bad && kind !== 'pin' ? 'alert' : kind), el('span', text.charAt(0).toUpperCase() + text.slice(1))); return row;
}
function fact(name, text) { const row = el('div', undefined, 'fact'); row.append(icon(name), el('span', text)); return row; }

function renderJobs() {
  const list = $('jobs'); list.replaceChildren();
  const open = board.jobs.filter(job => !job.assigned && !job.assignedAs).length;
  $('jobs-note').textContent = board.jobs.length ? `${open ? `${open} need${open === 1 ? 's' : ''} someone` : 'Every job has someone'}. Those waiting come first.` : 'No open jobs. A new job appears here with a suggestion as soon as it is created.';
  $('count-jobs').textContent = open ? String(open) : '';
  // Jobs that still need someone come first; within each group, soonest first (the server's order).
  const waiting = job => !job.assigned && !job.assignedAs;
  for (const job of [...board.jobs.filter(waiting), ...board.jobs.filter(job => !waiting(job))]) {
    const row = el('button', undefined, 'job'); row.type = 'button'; row.setAttribute('aria-current', String(job.id === chosen));
    const badge = el('span', job.assigned ? job.assigned.name : job.assignedAs || 'Needs someone', `badge${job.assigned || job.assignedAs ? '' : ' open'}`);
    row.append(el('span', job.customer, 'who'), badge, el('span', [job.service, job.jobId].filter(Boolean).join(' · '), 'what'), el('span', job.when || 'No time set yet', 'time'));
    row.addEventListener('click', () => { chosen = job.id; renderJobs(); renderDetail(true); });
    list.append(row);
  }
}

function renderDetail(open = false) {
  const pane = $('detail'), job = board.jobs.find(item => item.id === chosen);
  pane.replaceChildren();
  if (!job) { const title = el('h2', 'Choose a job'); title.id = 'detail-title'; pane.append(title, el('p', 'Pick a job to see who should take it and why.', 'muted')); $('detail-pane').classList.remove('open'); return; }
  const title = el('h2', job.customer); title.id = 'detail-title';
  const facts = el('div', undefined, 'facts');
  facts.append(fact('tool', [job.service || 'Service not supplied', job.jobId].join(' · ')), fact('pin', `${job.address || 'Address not supplied'}${job.zip ? '' : ' (no ZIP code, so distance cannot be worked out)'}`), fact('clock', job.when ? `${job.when}, about ${job.minutes >= 60 ? `${Math.round(job.minutes / 6) / 10} hours` : `${job.minutes} minutes`}` : 'No time set yet, so nobody\'s day can be checked'));
  const needs = el('div', undefined, 'tags');
  if (job.needs.length) for (const need of job.needs) needs.append(el('span', need, 'tag')); else needs.append(el('span', 'Nothing special needed', 'muted'));
  const needsNote = el('p', job.needs.length ? (job.needsListed ? 'Needs, as you listed them.' : 'Needs, read from the job\'s wording.') : '', 'muted');
  // What the owner told Darla by email about this job that was not an instruction. Only the owner sees it.
  const notes = el('div', undefined, 'owner-notes');
  if (job.ownerNotes && job.ownerNotes.length) { notes.append(el('p', 'Your notes by email', 'kicker')); for (const note of job.ownerNotes) notes.append(el('p', note, 'muted')); }
  pane.append(el('p', job.assigned ? `Assigned to ${job.assigned.name}` : job.assignedAs ? `Assigned to ${job.assignedAs}` : 'Needs someone', 'kicker'), title, facts, needs, needsNote, notes);

  // The owner's corrections: where it is, what it needs, how long it takes.
  const editor = el('details', undefined, 'editor'); const summary = el('summary', 'Change what this job needs');
  const form = el('form'); form.noValidate = true;
  const field = (id, label, value, hint) => { const tag = el('label', label); tag.htmlFor = id; if (hint) tag.append(' ', el('span', hint, 'hint')); const input = el('input'); input.id = id; input.value = value; input.autocomplete = 'off'; form.append(tag, input); return input; };
  const needsInput = field('job-needs', 'Equipment or skill needed', job.needs.join(', '), 'separate with commas');
  const pair = el('div', undefined, 'pair'), left = el('div'), right = el('div'); pair.append(left, right);
  const zipLabel = el('label', 'Job ZIP code'); zipLabel.htmlFor = 'job-zip'; const zipInput = el('input'); zipInput.id = 'job-zip'; zipInput.value = job.zip; zipInput.inputMode = 'numeric'; zipInput.maxLength = 10; left.append(zipLabel, zipInput);
  const minutesLabel = el('label', 'Minutes on site'); minutesLabel.htmlFor = 'job-minutes'; const minutesInput = el('input'); minutesInput.id = 'job-minutes'; minutesInput.value = String(job.minutes); minutesInput.inputMode = 'numeric'; right.append(minutesLabel, minutesInput);
  const save = el('button', 'Work it out again', 'quiet'); save.type = 'submit'; const row = el('div', undefined, 'row'); row.append(save); form.append(pair, row);
  form.addEventListener('submit', async event => {
    event.preventDefault(); save.disabled = true;
    try { const result = await call({ action: 'job', job: job.id, needs: needsInput.value, zip: zipInput.value, minutes: Number(minutesInput.value) }); board = result.board; said(`${job.jobId} worked out again.`); render(); }
    catch (error) { if (!error.door) said(error.message, true); } finally { save.disabled = false; }
  });
  editor.append(summary, form); pane.append(editor);

  if (!board.technicians.some(tech => tech.active)) { pane.append(el('p', 'Add your crew first. Dispatch needs to know where each person starts their day and what is on their truck.', 'none')); }
  else if (!job.suggested && !job.assigned && !job.assignedAs) pane.append(el('p', 'Nobody on your crew fits this job as it stands. The reasons are below; you can still send someone.', 'none'));
  const ranked = el('div', undefined, 'ranked');
  for (const entry of job.ranked) {
    const isAssigned = job.assigned?.id === entry.id, isPick = !job.assigned && job.suggested?.id === entry.id;
    const card = el('article', undefined, `tech${isPick || isAssigned ? ' pick' : ''}${entry.eligible ? '' : ' no'}`);
    const miles = el('div', entry.miles === null ? '–' : String(entry.miles), 'miles'); miles.append(el('small', entry.miles === null ? 'distance unknown' : 'miles, straight line'));
    const name = el('h3', entry.truck ? `${entry.name} · ${entry.truck}` : entry.name);
    const reasons = el('ul', undefined, 'reasons'); for (const reason of entry.reasons) reasons.append(reasonRow(reason));
    card.append(el('p', isAssigned ? 'Has this job' : isPick ? 'Suggested' : entry.eligible ? 'Could also go' : entry.free ? 'Missing equipment' : 'Busy then', 'label'), name, miles, reasons);
    if (!isAssigned) {
      const act = el('div', undefined, 'act'); const button = el('button', entry.free ? `Send ${entry.name}` : `Send ${entry.name} anyway`, isPick ? '' : 'quiet'); button.type = 'button';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try { const result = await call({ action: 'assign', job: job.id, technician_id: entry.id, anyway: !entry.free }); board = result.board; said(result.said); render(); }
        catch (error) { if (!error.door) said(error.message, true); } finally { button.disabled = false; }
      });
      act.append(button); card.append(act);
    }
    ranked.append(card);
  }
  pane.append(ranked);
  if (open && phone.matches) { $('detail-pane').classList.add('open'); $('detail-close').focus(); }
}

function renderCrew() {
  const list = $('crew'); list.replaceChildren();
  $('count-crew').textContent = board.technicians.filter(tech => tech.active).length ? String(board.technicians.filter(tech => tech.active).length) : '';
  if (!board.technicians.length) list.append(el('p', 'Nobody on the list yet. Add the first technician below.', 'muted'));
  for (const tech of board.technicians) {
    const row = el('article', undefined, `member${tech.active ? '' : ' off'}`);
    const edit = el('button', 'Edit', 'quiet'); edit.type = 'button'; edit.setAttribute('aria-label', `Edit ${tech.name}`);
    edit.addEventListener('click', () => fillEditor(tech));
    row.append(el('h3', tech.active ? tech.name : `${tech.name} (off the crew)`), edit,
      el('p', [tech.homeZip ? `Home base ${tech.homeZip}` : 'No home base ZIP', tech.truck || 'No truck listed'].join(' · ')),
      el('p', [...tech.equipment, ...tech.skills].length ? [...tech.equipment, ...tech.skills].join(', ') : 'No equipment or skills listed'),
      el('p', tech.jobs.length ? `Has: ${tech.jobs.map(job => `${job.customer} (${job.jobId})`).join(', ')}` : 'No open jobs'),
      el('p', tech.email ? `New jobs are emailed to ${tech.email}` : 'No email on file: you tell them yourself'));
    list.append(row);
  }
}
function fillEditor(tech) {
  $('tech-id').value = tech?.id || ''; $('tech-name').value = tech?.name || ''; $('tech-zip').value = tech?.homeZip || ''; $('tech-truck').value = tech?.truck || '';
  $('tech-equipment').value = (tech?.equipment || []).join(', '); $('tech-skills').value = (tech?.skills || []).join(', '); $('tech-email').value = tech?.email || ''; $('tech-phone').value = tech?.phone || ''; $('tech-active').checked = tech ? tech.active : true;
  $('tech-editor-title').textContent = tech ? `Edit ${tech.name}` : 'Add a technician'; $('tech-editor').open = Boolean(tech);
  if (tech) { $('tech-editor').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); $('tech-name').focus(); }
}

function render() { renderJobs(); renderDetail(); renderCrew(); $('distance-note').textContent = board.note; }
function setView(view) {
  document.querySelector('.tabs').dataset.view = view; document.querySelector('.grid').dataset.view = view;
  $('tab-jobs').setAttribute('aria-selected', String(view === 'jobs')); $('tab-crew').setAttribute('aria-selected', String(view === 'crew'));
}
async function load() {
  try {
    board = await call();
    $('door').hidden = true; $('board').hidden = false;
    // On a wide screen the first job that needs someone is opened straight away.
    if (!chosen && !phone.matches) chosen = (board.jobs.find(job => !job.assigned && !job.assignedAs) || board.jobs[0])?.id || '';
    render();
  } catch (error) { if (!error.door) said(error.message, true); }
}

$('tab-jobs').addEventListener('click', () => setView('jobs'));
$('tab-crew').addEventListener('click', () => setView('crew'));
$('detail-close').addEventListener('click', () => { $('detail-pane').classList.remove('open'); });
$('tech-cancel').addEventListener('click', () => fillEditor(null));
$('tech-form').addEventListener('submit', async event => {
  event.preventDefault(); $('tech-save').disabled = true;
  try {
    const name = $('tech-name').value;
    const result = await call({ action: 'technician', id: $('tech-id').value || undefined, name, home_zip: $('tech-zip').value, truck: $('tech-truck').value, equipment: $('tech-equipment').value, skills: $('tech-skills').value, email: $('tech-email').value, phone: $('tech-phone').value, active: $('tech-active').checked });
    board = result.board; fillEditor(null); said(`${name.trim()} saved. Suggestions were worked out again.`); render();
  } catch (error) { if (!error.door) said(error.message, true); } finally { $('tech-save').disabled = false; }
});
$('door-form').addEventListener('submit', async event => {
  event.preventDefault(); $('door-note').textContent = 'Checking…';
  try {
    const response = await fetch('/api/owner/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('door-password').value }), credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) { const data = await response.json().catch(() => ({})); $('door-note').textContent = data.error || 'That password was not accepted.'; return; }
    $('door-password').value = ''; $('door-note').textContent = ''; await load();
  } catch { $('door-note').textContent = 'Sign-in could not be reached. Try again.'; }
});
setView('jobs');
load();
