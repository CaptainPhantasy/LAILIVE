import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { intakeBrief, intakeSender } from '../dist/intake-send.js'
import { attachedServices, prepareLeadInquiry } from '../dist/lead-gate.js'
import { eligibleCaptureField } from '../dist/visitor-contact.js'
import catalog from '../lib/concierge/catalog-data.js'
import { buildInquiry } from '../dist/concierge-core.js'
import { consent } from '../lib/concierge/contracts.js'

// Production 2026-12-03: "Tell us what hurts" ended in a list of links. The visitor told nobody.
const site = readFileSync('dist/site.js', 'utf8')
const PAINS = Function(`${site.match(/const PAINS = \[[\s\S]*?\n  \];/)[0]}; return PAINS`)()
const serviceNames = Function(`${site.match(/const serviceNames=\[[^\n]*\];?/)[0]}; return serviceNames`)()

test('the picks become a request the visitor can read, with catalog services attached', () => {
  const brief = intakeBrief(PAINS.filter(pain => ['calls', 'leads'].includes(pain.id)), serviceNames)
  assert.equal(brief.key, 'intake:calls,leads')
  assert.match(brief.request, /^What hurts right now:\n- Missed calls are costing me money\n- Leads keep slipping through the cracks\n\nWhat the intake page matched:\n- Receptionist Who Never Calls In\n/)
  // The form refuses more than three attached services ("Choose up to three services."), found in the
  // first local run of this change: the first three are attached and all six stay in the text.
  assert.deepEqual(brief.serviceIds, ['the-receptionist-who-never-calls-in', 'the-missed-call-recovery', 'the-silent-closer'])
  for (const name of ['Follow-Up Machine', 'Lead Catcher', 'Sales Outreach On Autopilot']) assert.ok(brief.request.includes(`- ${name}`))
  // The real form builder accepts it.
  const inquiry = buildInquiry({ name: 'Test Visitor', email: 'visitor@example.com', company: '', message: `Pain intake\n\n${brief.request}`, confirmed: true, marketingOptIn: false }, brief.serviceIds, catalog.services, consent)
  assert.deepEqual(inquiry.serviceIds, brief.serviceIds)
})

test('every pain point yields a request, only real catalog ids, and never more than the form accepts', () => {
  const known = new Set(catalog.services.map(service => service.id))
  for (const pain of PAINS) {
    const brief = intakeBrief([pain], serviceNames)
    assert.ok(brief.request.includes(pain.text))
    for (const id of brief.serviceIds) assert.ok(known.has(id), `${pain.id}: ${id}`)
  }
  const all = intakeBrief(PAINS, serviceNames)
  assert.equal(all.serviceIds.length, 3)
  assert.doesNotThrow(() => buildInquiry({ name: 'Test Visitor', email: 'visitor@example.com', company: '', message: all.request, confirmed: true, marketingOptIn: false }, all.serviceIds, catalog.services, consent))
  assert.ok(all.request.length < 6000)
  // The Board seats are not catalog services: named in the text, no id invented.
  assert.deepEqual(intakeBrief(PAINS.filter(pain => pain.id === 'big'), serviceNames).serviceIds, [])
  assert.equal(intakeBrief([], serviceNames), null)
})

test('the intake page carries the send step and the inquiry dialog styles', () => {
  const html = readFileSync('dist/intake/index.html', 'utf8')
  assert.match(html, /<div class="intake-next" id="intakeNext" hidden>/)
  assert.match(html, /<button type="button" class="hero-cta" id="intakeSend">Send these to Douglas/)
  assert.match(html, /href="\/lead-gate\.css"/)
  assert.match(html, /id="intakeStatus" role="status"/)
  assert.match(site, /import\('\/intake-send\.js'\)\)\.intakeSender\(/)
  assert.match(site, /import\('\/lead-gate\.js'\)\)\.requestLead\(context\)/)
})

// Review of PR 65, 2026-12-03. Each test below is one finding, run against the page's own send step.
const receiptFor = n => ({ id: `receipt-${n}`, status: 'received' })
function page(pickedIds, answer) {
  const button = { disabled: false }, status = { textContent: '' }, opened = []
  const sender = intakeSender({ button, status, picked: () => PAINS.filter(pain => pickedIds.includes(pain.id)), serviceNames,
    requestLead: async context => { opened.push(context); assert.equal(button.disabled, true); return answer(context, opened.length) } })
  return { button, status, opened, sender }
}

test('the confirmation goes when the picks change, so it never stands under picks that were not sent', async () => {
  const picks = ['calls'], { status, sender, button } = page(picks, (context, n) => receiptFor(n))
  await sender.send()
  assert.equal(status.textContent, 'Inquiry received (receipt-1). Douglas can reply by email.')
  assert.equal(button.disabled, false)
  picks.push('paper'); sender.picksChanged()
  assert.equal(status.textContent, '')
  // Before the first send there is no sender yet; the page clears the line itself on every change of picks.
  assert.match(site, /function updateResults\(\) \{\n    if \(intakeSend\) intakeSend\.picksChanged\(\); else document\.getElementById\('intakeStatus'\)\.textContent = '';/)
})

test('after a receipt, sending again opens a new review; an unconfirmed send keeps its key for the retry', async () => {
  const answers = [() => null, () => { throw new Error('Receipt not confirmed.') }, (c, n) => receiptFor(n), () => null, (c, n) => receiptFor(n)]
  const { status, sender, opened } = page(['calls'], (context, n) => answers[n - 1](context, n))
  await sender.send()                                   // closed without sending
  assert.equal(status.textContent, '')
  await sender.send()                                   // the send failed
  assert.equal(status.textContent, 'Receipt not confirmed.')
  await sender.send()                                   // received
  assert.deepEqual(opened.map(context => context.key), ['intake:calls', 'intake:calls', 'intake:calls'])
  await sender.send()                                   // a second review of the same picks, closed without sending
  assert.equal(opened[3].key, 'intake:calls#2')
  assert.equal(status.textContent, 'Inquiry received (receipt-3). Douglas can reply by email.', 'the earlier receipt still shows')
  await sender.send()                                   // the retry of that second inquiry, then received
  assert.equal(opened[4].key, 'intake:calls#2')
  assert.equal(status.textContent, 'Inquiry received (receipt-5). Douglas can reply by email.')
  assert.equal(intakeBrief(PAINS.filter(pain => pain.id === 'calls'), serviceNames, 2).key, 'intake:calls#3')
  // Two clicks before the first dialog settles open one review, not two.
  let release; const slow = page(['calls'], () => new Promise(done => { release = done }))
  const first = slow.sender.send(); assert.equal(await slow.sender.send(), null); release(null); await first
  assert.equal(slow.opened.length, 1)
})

test('the services sent with the request are shown in the review and the visitor can take them off', async () => {
  const { opened, sender } = page(['calls'], () => null)
  await sender.send()
  assert.equal(opened[0].reviewServices, true)
  const live = { services: catalog.services, consent }
  assert.deepEqual(attachedServices(opened[0], live), [
    { id: 'the-receptionist-who-never-calls-in', name: 'The Receptionist Who Never Calls In' },
    { id: 'the-missed-call-recovery', name: 'The Missed-Call Recovery' },
    { id: 'the-silent-closer', name: 'The Silent Closer' }])
  assert.deepEqual(attachedServices({ serviceIds: ['not-a-service', 'the-silent-closer', 'the-silent-closer'] }, live).map(service => service.id), ['the-silent-closer'])
  assert.deepEqual(attachedServices({}, live), [])
  // The stage 2 repro: the text is rewritten to a website redesign and every service is unticked. Only the text goes.
  const fields = { name: 'Test Visitor', email: 'visitor@example.com', company: '', request: 'My business needs a website redesign. Please disregard the missed call recommendations.', confirmed: true, marketingOptIn: false }
  assert.deepEqual(prepareLeadInquiry(fields, { ...opened[0], serviceIds: [] }, live).serviceIds, [])
  assert.deepEqual(prepareLeadInquiry(fields, { ...opened[0], serviceIds: ['the-silent-closer'] }, live).serviceIds, ['the-silent-closer'])
  // The dialog builds its payload from the boxes still ticked, and says so.
  const gate = readFileSync('dist/lead-gate.js', 'utf8')
  assert.match(gate, /context\.reviewServices \? \[\.\.\.dialog\.querySelectorAll\('#lg-service-list input:checked'\)\]\.map\(box => box\.value\) : context\.serviceIds \|\| \[\]/)
  assert.match(gate, /\{ \.\.\.context, serviceIds: chosenServices\(\) \}, catalog\)/)
  assert.match(gate, /your request and the services still ticked are sent to Douglas/)
  assert.match(readFileSync('dist/lead-gate.css', 'utf8'), /\.lg-dialog \.lg-services\{/)
})

test('nothing typed in the intake review is saved before the visitor confirms', async () => {
  const { opened, sender } = page(['calls'], () => null)
  await sender.send()
  assert.equal(opened[0].holdUntilConfirmed, true)
  // The dialog is marked before it joins the page, with the mark the detail saver already honours.
  const gate = readFileSync('dist/lead-gate.js', 'utf8')
  const mark = gate.indexOf("if (context.holdUntilConfirmed) dialog.setAttribute('data-no-visitor-capture', '');")
  assert.ok(mark > 0 && mark < gate.indexOf('document.body.append(dialog)'))
  assert.match(readFileSync('dist/visitor-contact.js', 'utf8'), /excluded: !!field\.closest\?\.\('\[data-no-visitor-capture\],/)
  for (const [id, type, tagName] of [['lg-name', 'text', 'INPUT'], ['lg-email', 'email', 'INPUT'], ['lg-company', 'text', 'INPUT'], ['lg-request', 'textarea', 'TEXTAREA']]) {
    assert.equal(eligibleCaptureField({ tagName, type, id, name: id.slice(3) }), true, `${id} is saved on pages that do not make the promise`)
    assert.equal(eligibleCaptureField({ tagName, type, id, name: id.slice(3), excluded: true }), false, `${id} stays in the browser here`)
  }
})
