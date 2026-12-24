import { z } from 'zod';
import { leadSourceInput } from '../lead-source.js';
export const noticeVersion = 'visitor-contact-2026-09-25-v1';
export const identifierSchema = z.object({ kind: z.enum(['name','company','email','phone','address']), value: z.string().trim().min(2).max(300) }).strict();
export const visitorInput = z.object({ visitorId: z.string().uuid(), page: z.string().regex(/^\/(?!\/)[^?#]*$/).max(200), fieldName: z.string().max(120), value: z.string().trim().min(2).max(8000), noticeVersion: z.literal(noticeVersion), signals: z.object({ collection: z.literal('notice-shown'), inquiryReply: z.boolean(), marketing: z.boolean() }).strict(), source: leadSourceInput.optional() }).strict();
const explicitFields = Object.freeze({
  'lg-company':'company','lg-name':'name','lg-email':'email',
  'cg-company':'company','cg-share-company':'company','cg-name':'name',
  'cg-email':'email','cg-phone':'phone','cg-address':'address'
});
export function explicitIdentifierKind(fieldName) {
  return Object.hasOwn(explicitFields,fieldName) ? explicitFields[fieldName] : null;
}
export function directIdentifiers({ fieldName, value }) {
  // An address mentioned in prose could belong to a competitor or an example.
  // Only an explicit self-contact field permits extraction without attribution.
  const kind=explicitIdentifierKind(fieldName);
  if(!kind || typeof value!=='string') return [];
  const identifier={kind,value:value.trim()};
  if(!identifierSchema.safeParse(identifier).success) return [];
  if(kind==='email' && !z.string().email().safeParse(identifier.value).success) return [];
  return [identifier];
}
export function uniqueIdentifiers(items) {
  const seen=new Set();
  return items.filter(item => { const key=`${item.kind}:${item.value.toLowerCase()}`; if(seen.has(key)) return false; seen.add(key); return true; });
}
export function groundedIdentifiers(items, text) {
  return uniqueIdentifiers(items.filter(item => identifierSchema.safeParse(item).success && text.toLowerCase().includes(item.value.toLowerCase())));
}
