import { z } from 'zod';
import { SLUG_PATTERN } from './company-record.js';

// The shape of a company's own details, in plain-words messages the page shows next to
// each field. Used by the company's own install (lib/company-details.js) and by the
// platform console, so both refuse the same things for the same reasons.
export const email = z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter an email address like name@example.com.');
const httpsUrl = z.string().trim().max(500, 'Keep the link under 500 characters.').refine(value => !value || value.startsWith('https://'), 'Use a link that starts with https://.').default('');
export const slugField = z.string().trim().regex(SLUG_PATTERN, 'Use 2 to 40 lowercase letters, numbers or hyphens.');
export const mobile = z.string().trim().regex(/^$|^\+1\d{10}$/, 'Enter a US mobile number as +1 and 10 digits.').default('');
export const companyName = z.string().trim().min(2, 'Enter the company name (at least 2 characters).').max(120, 'Keep the name under 120 characters.');

export const companySchema = z.object({
  name: companyName,
  domain: z.string().trim().max(200, 'Keep the domain under 200 characters.').default(''),
  logoUrl: httpsUrl,
  brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #244337.').default('#244337'),
  timezone: z.string().trim().min(3, 'Choose a time zone.').max(60).default('America/Indianapolis'),
}).strict();

export const ownerSchema = z.object({
  signInEmail: email,
  notificationEmails: z.array(email).max(5, 'Use up to five notification addresses.').default([]),
  mobile,
}).strict();

export const receptionistSchema = z.object({
  name: z.string().trim().min(1, 'Give the receptionist a name.').max(60, 'Keep the name under 60 characters.').default('Darla'),
  enabled: z.boolean().default(true),
  greeting: z.string().trim().max(300, 'Keep the greeting under 300 characters.').default(''),
  hours: z.string().trim().max(200, 'Keep the hours under 200 characters.').default(''),
}).strict();

export const issuesOf = error => error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));
