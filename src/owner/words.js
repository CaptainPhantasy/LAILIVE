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
    jobs: data.jobs ? data.jobs.jobs.filter(job => job.status !== 'complete').length : null,
  };
}
