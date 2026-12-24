// The sentences the workspace says about its own state, kept apart from the page so
// they can be checked without a browser.
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// What the line under the title says once the records have been asked for.
// `data` holds each section that loaded; `failed` names the ones that did not.
// `closed(kind, id)` says whether an item is out of its open list (closed with an outcome, in
// Trash, or snoozed); those are kept and listed apart, so the counts here are of the open ones.
export function loadedNotice(data, failed = [], closed = () => false) {
  if (failed.length) return { text: `Some sections could not be loaded: ${failed.join(', ')}. Use Refresh records to retry.`, error: true };
  const parts = [];
  const open = (kind, items, id = item => item.id) => items.filter(item => !closed(kind, id(item)));
  if (data.inquiries) parts.push(plural(open('inquiry', data.inquiries.inquiries).length, 'inquiry', 'inquiries'));
  if (data.documents) parts.push(plural(open('document', data.documents.documents).length, 'document'));
  if (data.invoices) parts.push(plural(data.invoices.invoices.filter(invoice => invoice.status === 'open' && !closed('invoice', invoice.documentId)).length, 'open invoice'));
  if (data.jobs) parts.push(plural(open('job', data.jobs.jobs, job => job.jobId).length, 'job'));
  if (data.activity) parts.push(plural(data.activity.calls.length + data.activity.bookings.length + data.activity.reviews.length + data.activity.followups.length, 'activity item'));
  if (data.contacts) parts.push(plural(data.contacts.contacts.length, 'visitor contact'));
  const shut = (data.inquiries ? data.inquiries.inquiries.filter(item => closed('inquiry', item.id)).length + (data.inquiries.quotes || []).filter(item => closed('quote', item.id)).length : 0)
    + (data.documents ? data.documents.documents.filter(item => closed('document', item.id)).length : 0)
    + (data.jobs ? data.jobs.jobs.filter(item => closed('job', item.jobId)).length : 0)
    + (data.invoices ? data.invoices.invoices.filter(item => closed('invoice', item.documentId)).length : 0);
  return { text: `Loaded ${parts.join(', ')}${shut ? `, plus ${shut} snoozed, closed or in Trash (listed under each section)` : ''}.`, error: false };
}

// Signed out is not a failure: nothing was refused but the door. The owner is told
// how to open it, not that eight sections broke.
export const signedOutNotice = configured => configured === false
  ? 'Choose your owner password to open the workspace.'
  : 'Enter your owner password to open your workspace.';

// The count shown beside each section in the jump links; null leaves it blank.
export function sectionCounts(data, closed = () => false) {
  return {
    inquiries: data.inquiries ? data.inquiries.inquiries.filter(inquiry => !closed('inquiry', inquiry.id)).length : null,
    documents: data.documents ? data.documents.documents.filter(doc => doc.status === 'draft' && !closed('document', doc.id)).length : null,
    invoices: data.invoices ? data.invoices.invoices.filter(invoice => invoice.status === 'open' && !closed('invoice', invoice.documentId)).length : null,
    // A finished job is stored as 'done' (JOB_STATUSES in lib/jobs.js); a cancelled one as 'cancelled'.
    jobs: data.jobs ? data.jobs.jobs.filter(job => !['done', 'cancelled'].includes(job.status) && !closed('job', job.jobId)).length : null,
  };
}

// What Mark paid says. The server records the payment and then closes the invoice's
// Stripe pay link; when Stripe cannot be reached it answers with a warning, and the
// owner must be told a customer could still pay through the link already sent.
export function markPaidNotice(title, result = {}) {
  if (result.warning) return { text: `${title} is marked paid, but its Stripe pay link is still open, so a customer could still pay through it. Use "Close the pay link" on this invoice under Recently closed to try again.`, error: true };
  return { text: `${title} marked paid.`, error: false };
}
export function closeLinkNotice(title, result = {}) {
  if (result.warning) return { text: `The Stripe pay link for ${title} is still open. Stripe could not be reached; try again in a few minutes.`, error: true };
  return { text: `The pay link for ${title} is closed.`, error: false };
}
