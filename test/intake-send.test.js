import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { intakeBrief } from '../dist/intake-send.js'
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
  assert.match(site, /import\('\/intake-send\.js'\), import\('\/lead-gate\.js'\)/)
})
