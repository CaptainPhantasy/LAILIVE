import { fillTemplate, identityValues, loadAgentProfile, promptSections } from './agent-profile.js';
import { parseBookingHours, describeBookingHours } from './booking-hours.js';

// Darla's prompt, greeting, voice and hours live as files in
// tenants/legacy-ai/agent/ (see its README). This module puts them on the agent,
// with the platform record's name, greeting, hours and company swapped in.
//
// The receptionist prompt (prompts/1-receptionist.md) is the noncredential text
// from the actual SignalWire script response for call
// 21b3e905-6413-4d67-b0be-2dac7863e3a0 on 2026-10-06 22:51:48.779 UTC, with
// "Never book slots directly" reworded for live booking.

/**
 * @param agent the SignalWire agent to configure
 * @param inquiryNotice the shared consent notice, used when the profile has no messageNotice
 * @param facts the platform record's receptionist facts (empty means the profile's own)
 * @param options.profile the tenant agent profile (lib/agent-profile.js)
 * @param options.features which optional prompt sections are on (default: the profile's switches)
 */
export function applyDarlaConfiguration(agent, inquiryNotice, { name = '', greeting = '', hours = '', company = '' } = {}, { profile = loadAgentProfile(), features = profile.features } = {}) {
  const builtIn = profile.identity;
  const receptionistName = String(name || '').trim();
  const companyName = String(company || '').trim();
  const hoursText = String(hours || '').trim();
  // Live booking offers one-hour appointments inside the hours she states. Hours
  // that don't read as one day range and one time range pause booking.
  const schedule = parseBookingHours(hoursText || profile.hours);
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
  // The identity callers hear: the record's name and company where it has them.
  const spoken = { ...identityValues(profile), receptionistName: receptionistName || builtIn.receptionistName, company: companyName || builtIn.company, hours: hoursText || profile.hours };
  // The one-sentence notice before a save, also stored as what the caller heard.
  // The shared notice (lib/concierge/contracts.js) is worded for Legacy AI.
  const receiving = spoken.company;
  const noticeText = profile.messageNotice
    ? fillTemplate(profile.messageNotice, spoken)
    : receiving !== 'Legacy AI' ? String(inquiryNotice).replaceAll('Legacy AI Solutions', () => receiving).replaceAll('Legacy AI', () => receiving) : inquiryNotice;
  const bookingRules = fillTemplate(profile.files[schedule ? profile.booking.rules : profile.booking.pausedForCustomHours], { ...spoken, bookingWindow: schedule ? describeBookingHours(schedule) : '' });
  const [main, ...rest] = promptSections(profile, features);
  const values = { ...spoken, inquiryNotice: noticeText, bookingRules };
  // The main prompt is filled with the built-in identity, then renamed for the
  // record; the later sections take the record's values directly.
  const opening = rehour(renameReceptionist(renameCompany(fillTemplate(main, identityValues(profile)))));
  agent.setPromptText([opening, ...rest.map(section => fillTemplate(section, values))].join('\n\n'));
  agent.setLanguages(profile.languages);
  agent.setParams({ static_greeting: spokenGreeting });
  // The saved consent evidence and the booking engine must match what the
  // caller actually heard.
  agent.inquiryNoticeText = noticeText;
  agent.schedule = schedule;
  agent.customHours = !schedule;
  return agent;
}
