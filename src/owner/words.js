// The sentences the workspace says about its own state, kept apart from the page so
// they can be checked without a browser.
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// What the line under the title says once the records have been asked for.
// `data` holds each section that loaded; `failed` names the ones that did not.
export function loadedNotice(data, failed = []) {
  if (failed.length) return { text: `Some sections could not be loaded: ${failed.join(', ')}. Use Refresh records to retry.`, error: true };
  const parts = [];
  if (data.inquiries) parts.push(plural(data.inquiries.inquiries.length, 'inquiry', 'inquiries'));
  if (data.documents) parts.push(plural(data.documents.documents.length, 'document'));
  if (data.invoices) parts.push(plural(data.invoices.invoices.filter(invoice => invoice.status === 'open').length, 'open invoice'));
  if (data.jobs) parts.push(plural(data.jobs.jobs.length, 'job'));
  if (data.activity) parts.push(plural(data.activity.calls.length + data.activity.bookings.length + data.activity.reviews.length + data.activity.followups.length, 'activity item'));
  if (data.contacts) parts.push(plural(data.contacts.contacts.length, 'visitor contact'));
  return { text: `Loaded ${parts.join(', ')}.`, error: false };
}

// Signed out is not a failure: nothing was refused but the door. The owner is told
// how to open it, not that eight sections broke.
export const signedOutNotice = configured => configured === false
  ? 'Choose your owner password to open the workspace.'
  : 'Enter your owner password to open your workspace.';

// The count shown beside each section in the jump links; null leaves it blank.
export function sectionCounts(data) {
  return {
    inquiries: data.inquiries ? data.inquiries.inquiries.length : null,
    documents: data.documents ? data.documents.documents.filter(doc => doc.status === 'draft').length : null,
    invoices: data.invoices ? data.invoices.invoices.filter(invoice => invoice.status === 'open').length : null,
    // A finished job is stored as 'done' (JOB_STATUSES in lib/jobs.js).
    jobs: data.jobs ? data.jobs.jobs.filter(job => job.status !== 'done').length : null,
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
