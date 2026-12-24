// The practice copy: the whole website, every page and form, on made-up records only.
// It is on when SITE_PRACTICE is "true", and always on any Vercel deployment that is not
// production. While it is on, nothing here reads DATABASE_URL or a calendar, mail, phone
// or AI key, even when one is present. The live website never sets SITE_PRACTICE, and
// scripts/website-only.mjs stops a build of legacyai.space that does.
export const isPractice = (env = process.env) => String(env.SITE_PRACTICE || '').toLowerCase() === 'true' || (Boolean(env.VERCEL_ENV) && env.VERCEL_ENV !== 'production');

export const PRACTICE_NOTE = 'This is a practice copy of the website, so this answer is made up.';

// A calendar that lives in memory. Nothing in it is a real appointment.
export function practiceCalendar(calendarId) {
  const events = new Map();
  const within = (event, min, max) => Date.parse(event.start.dateTime) < Date.parse(max) && Date.parse(event.end.dateTime) > Date.parse(min);
  return {
    configured: true, calendarId,
    async busy(min, max) { return [...events.values()].filter(event => within(event, min, max)).map(event => ({ start: event.start.dateTime, end: event.end.dateTime })); },
    async insert(event) { const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; },
    async get(id) { if (!events.has(id)) throw new Error('Not found'); return events.get(id); },
    async list(min, max) { return [...events.values()].filter(event => within(event, min, max)); },
    async patch(id, changes) { const saved = { ...events.get(id), ...changes }; events.set(id, saved); return saved; },
  };
}

// Stand-ins for the AI answers, in the shapes the real ones have.
export const practiceGeneration = {
  async identify() { return []; },
  async chat() { return { reply: `${PRACTICE_NOTE} On the live website the assistant answers from your services and helps a visitor prepare an inquiry.`, serviceIds: [], nextSteps: ['Open the inquiry form and send a made-up inquiry.'] }; },
};
export function practiceBoard({ prompt }) {
  const parts = [`${PRACTICE_NOTE}\n\n`, `You asked: ${prompt}\n\n`, 'On the live website five advisors examine the decision here, then give a recommendation, the strongest objection, the risks and the next steps.'];
  return { textStream: (async function* () { for (const part of parts) yield part; })() };
}
export async function practiceReport(transcript) {
  return { customer: '', location: '', jobDate: '', preparedBy: '', sections: [{ kind: 'summary', content: transcript, excerpts: [transcript] }], review: { passed: true, failedChecks: [] } };
}
export async function practiceChat({ messages, tools }) {
  const said = messages.at(-1).content, email = said.match(/[^\s@<>,]+@[^\s@<>,]+\.[a-z]{2,}/i)?.[0];
  if (email) {
    const result = await tools.leave_message.execute({ name: 'Practice Visitor', email, request: said, confirmed: true });
    return { text: `${PRACTICE_NOTE} ${result.saved ? 'Your message was taken on the practice copy. Nobody was emailed.' : result.reason}` };
  }
  if (/\b(book|appointment|time|visit)\b/i.test(said)) {
    const open = await tools.check_availability.execute({ fromDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Indianapolis' }) });
    return { text: `${PRACTICE_NOTE} ${open.slots?.length ? `Made-up open times: ${open.slots.slice(0, 3).map(slot => slot.label).join('; ')}. Book one on the Book Online page.` : 'No open times were found.'}` };
  }
  return { text: `${PRACTICE_NOTE} Ask about a visit, or leave your email address and a message.` };
}
