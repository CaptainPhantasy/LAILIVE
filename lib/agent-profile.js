import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import legacyAi from '../tenants/legacy-ai/agent/agent.config.js';

// A tenant's phone agent is a folder: tenants/<slug>/agent/ holds agent.config.js
// (plain values and switches), prompts/ (the text the agent is given) and
// knowledge.md (what it can search on a call). This module validates a folder
// and turns it into the pieces the SignalWire agent is built from.
//
// To add a tenant: copy tenants/_template/agent/ to tenants/<slug>/agent/, edit
// it, and add one import line to PROFILES below (tenants/_template/agent/README.md).
// A deployment with TENANT_SLUG naming no folder here keeps Legacy AI's profile,
// with the platform record's name, greeting, hours and company swapped in, which
// is how the receptionist behaved before profiles existed.
export const PROFILES = { 'legacy-ai': legacyAi };

const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/, 'Use a .md file name in this folder, with no path.');
const text = (min, max) => z.string().trim().min(min).max(max);
const FEATURES = ['confirmationCheck', 'callerNumber', 'returningCallers', 'calendarFirst'];
const gate = z.object({ question: text(10, 8000), onFail: text(10, 2000) }).strict();

export const agentProfileSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
  identity: z.object({
    receptionistName: text(1, 60), company: text(2, 120), companyLongName: text(2, 160),
    ownerName: text(1, 60), publicPhone: text(7, 30), publicEmail: z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
  }).strict(),
  greeting: text(5, 300),
  greetingNoBarge: z.boolean(),
  timezone: z.string().regex(/^[A-Za-z]+(\/[A-Za-z_-]+){1,2}$/),
  messageNotice: text(10, 300),
  fillers: z.record(z.enum(['check_availability', 'book_appointment', 'save_request']), z.record(z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$|^default$/), z.array(text(2, 120)).min(1).max(6))),
  hours: text(2, 200),
  languages: z.array(z.object({ name: text(2, 40), code: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$|^multi$/), voice: text(3, 120) }).strict()).min(1).max(8),
  model: z.string().regex(/^[a-z0-9][a-z0-9.\-]{1,60}(@[a-z0-9\-]{2,30})?$/i),
  prompt: z.array(z.object({ file: fileName, feature: z.enum(FEATURES).optional() }).strict()).min(1).max(20),
  booking: z.object({ rules: fileName, pausedForCustomHours: fileName }).strict(),
  callSummary: fileName,
  knowledge: z.object({
    file: fileName, sha256: z.string().regex(/^[0-9a-f]{64}$/),
    searchTool: z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{2,63}$/), description: text(10, 500) }).strict(),
  }).strict(),
  pronunciations: z.array(z.object({ replace: text(1, 120), with: text(1, 200) }).strict()).max(100),
  mishearings: z.array(z.object({ pattern: text(1, 300), replace: text(1, 200) }).strict()).max(100),
  features: z.object(Object.fromEntries(FEATURES.map(name => [name, z.boolean()]))).strict(),
  confirmationCheck: z.object({ threshold: z.number().gt(0).max(1), save: gate, book: gate }).strict(),
  // null turns the call limit off.
  callLimit: z.object({ minutes: z.number().int().min(2).max(240), wrapUp: fileName }).strict().nullable(),
}).strict();

const cache = new Map();

/**
 * The validated profile for a tenant slug, with every file it names read into
 * `files` and the knowledge file checked against its pinned hash. Throws with
 * the field or file at fault, so a broken edit fails the tests, not a call.
 */
export function loadAgentProfile(slug = 'legacy-ai') {
  const key = PROFILES[slug] ? slug : 'legacy-ai';
  if (!cache.has(key)) cache.set(key, buildAgentProfile(PROFILES[key], new URL(`../tenants/${key}/agent/`, import.meta.url), key));
  return cache.get(key);
}

/** Validate a config and read its folder. `folder` is a file: URL ending in /. */
export function buildAgentProfile(source, folder, expectedSlug) {
  const where = `${decodeURIComponent(folder.pathname).replace(/^.*\/(tenants\/)/, '$1')}agent.config.js`;
  const parsed = agentProfileSchema.safeParse(source);
  if (!parsed.success) throw new Error(`${where}: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  const config = parsed.data;
  if (expectedSlug && config.slug !== expectedSlug) throw new Error(`${where}: slug must be "${expectedSlug}".`);
  const read = name => readFileSync(new URL(name, folder), 'utf8');
  // A prompt file ends with one newline for editors; the agent gets the text without it.
  const prompt = name => read(`prompts/${name}`).replace(/\r\n/g, '\n').replace(/\n$/, '');
  const names = [...config.prompt.map(part => part.file), config.booking.rules, config.booking.pausedForCustomHours, config.callSummary, ...(config.callLimit ? [config.callLimit.wrapUp] : [])];
  const files = Object.fromEntries(names.map(name => [name, prompt(name)]));
  const knowledge = read(config.knowledge.file);
  const sha = createHash('sha256').update(knowledge).digest('hex');
  if (sha !== config.knowledge.sha256) throw new Error(`${where}: ${config.knowledge.file} changed; set knowledge.sha256 to ${sha} once the new text is approved.`);
  for (const rule of config.mishearings) new RegExp(rule.pattern, 'i');
  return Object.freeze({ ...config, files, knowledgeText: knowledge });
}

/**
 * Fill {{name}} placeholders. An unknown placeholder is an error rather than
 * text the caller would hear. ${global_data.x} placeholders are SignalWire's
 * and pass through untouched.
 */
export function fillTemplate(template, values) {
  return template.replace(/\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g, (match, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Unknown prompt placeholder {{${name}}}.`);
    return String(values[name]);
  });
}

/** The profile's own identity as {{placeholder}} values. */
export function identityValues(profile) {
  const { receptionistName, company, companyLongName, ownerName, publicPhone, publicEmail } = profile.identity;
  return { receptionistName, company, companyLongName, ownerName, publicPhone, publicEmail, hours: profile.hours };
}

/** The prompt sections that are on for this profile, in order. */
export function promptSections(profile, features = profile.features) {
  return profile.prompt.filter(part => !part.feature || features[part.feature]).map(part => profile.files[part.file]);
}
