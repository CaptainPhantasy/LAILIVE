import { fillTemplate, identityValues, loadAgentProfile, promptSections } from './agent-profile.js';

// The only schedule the booking engine (lib/booking-live.js) can offer today,
// in the words the receptionist says it. Any other hours, from the record or
// from a tenant profile, pause live booking: she takes a request instead.
export const CALENDAR_HOURS = 'Monday–Friday, 8am–5pm Indiana time';

// Darla's prompt, greeting, voice and hours live as files in
// tenants/legacy-ai/agent/ (see its README). This module puts them on the agent,
// with the platform record's name, greeting, hours and company swapped in.
//
// The receptionist prompt (prompts/1-receptionist.md) is the noncredential text
// from the actual SignalWire script response for call
// 21b3e905-6413-4d67-b0be-2dac7863e3a0 on 2026-10-06 22:51:48.779 UTC, with the
// two wording changes this module used to make at runtime already applied.

/**
 * @param agent the SignalWire agent to configure
 * @param inquiryNotice the consent notice the caller hears before a save
 * @param facts the platform record's receptionist facts (empty means the profile's own)
 * @param options.profile the tenant agent profile (lib/agent-profile.js)
 * @param options.features which optional prompt sections are on (default: the profile's switches)
 */
export function applyDarlaConfiguration(agent, inquiryNotice, { name = '', greeting = '', hours = '', company = '' } = {}, { profile = loadAgentProfile(), features = profile.features } = {}) {
  const builtIn = profile.identity;
  const receptionistName = String(name || '').trim();
  const companyName = String(company || '').trim();
  const hoursText = String(hours || '').trim();
  // Custom hours could exclude the booking engine's window, so live booking
  // pauses unless the hours she states are the ones the calendar uses.
  const customHours = (hoursText || profile.hours) !== CALENDAR_HOURS;
  const renamed = (receptionistName && receptionistName !== builtIn.receptionistName) || (companyName && companyName !== builtIn.company);
  const spokenGreeting = String(greeting || '').trim()
    || (renamed ? `Thank you for calling ${companyName || builtIn.company}. I'm ${receptionistName || builtIn.receptionistName}, the AI receptionist. How can I help?` : profile.greeting);
  // Only replace identity when the record supplies a different value, so an
  // unprovisioned deployment keeps the exact built-in prompt.
  const renameCompany = value => companyName && companyName !== builtIn.company
    ? String(value).replaceAll(builtIn.companyLongName, () => companyName).replaceAll(builtIn.company, () => companyName)
    : value;
  const renameReceptionist = value => receptionistName && receptionistName !== builtIn.receptionistName ? String(value).replaceAll(builtIn.receptionistName, () => receptionistName) : value;
  const rehour = value => hoursText ? String(value).replaceAll(profile.hours, () => hoursText) : value;
  // The spoken consent must name the company that receives the inquiry. The
  // shared notice (lib/concierge/contracts.js) is worded for Legacy AI.
  const receiving = companyName || builtIn.company;
  const noticeText = receiving !== 'Legacy AI' ? String(inquiryNotice).replaceAll('Legacy AI Solutions', () => receiving).replaceAll('Legacy AI', () => receiving) : inquiryNotice;
  const bookingRules = profile.files[customHours ? profile.booking.pausedForCustomHours : profile.booking.rules];
  const [main, ...rest] = promptSections(profile, features);
  const values = { ...identityValues(profile), inquiryNotice: noticeText, hours: hoursText || profile.hours, bookingRules: fillTemplate(bookingRules, identityValues(profile)) };
  // The main prompt is filled with the built-in identity, then renamed for the
  // record; the later sections take the record's notice and hours directly.
  const opening = rehour(renameReceptionist(renameCompany(fillTemplate(main, identityValues(profile)))));
  agent.setPromptText([opening, ...rest.map(section => fillTemplate(section, values))].join('\n\n'));
  agent.setLanguages(profile.languages);
  agent.setParams({ static_greeting: spokenGreeting });
  // The saved consent evidence and the booking guard must match what the
  // caller actually heard, not the built-in wording.
  agent.inquiryNoticeText = noticeText;
  agent.customHours = customHours;
  return agent;
}
