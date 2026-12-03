// Turns the pain points a visitor picked on /intake/ into the request the inquiry dialog shows
// for review. Nothing is sent from here; the visitor reads it, adds reply details and confirms.
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const MAX_ATTACHED = 3;
const bare = name => name.toLowerCase().replace(/^the /, '');

export function intakeBrief(pains, serviceNames = [], round = 0) {
  const picked = pains.filter(pain => pain && typeof pain.text === 'string' && Array.isArray(pain.solutions));
  if (!picked.length) return null;
  const matched = [...new Set(picked.flatMap(pain => pain.solutions))];
  // Catalog ids come from the catalog's own names; picks that are not catalog services (the Board seats) stay in the text only.
  // The inquiry form attaches at most three services, so the first three matches are attached and every match stays in the text.
  const serviceIds = [...new Set(matched.map(name => serviceNames.find(known => bare(known) === bare(name))).filter(Boolean).map(slug))].slice(0, MAX_ATTACHED);
  const request = ['What hurts right now:', ...picked.map(pain => `- ${pain.text}`), '', 'What the intake page matched:', ...matched.map(name => `- ${name}`)].join('\n');
  // A retry of an unconfirmed send keeps its key (and so its idempotency key). Each inquiry already received moves the
  // round on, so sending again opens a new review instead of replaying the old receipt.
  return { key: `intake:${picked.map(pain => pain.id).sort().join(',')}${round ? `#${round + 1}` : ''}`, request, serviceIds };
}

const UNREACHABLE = 'The inquiry service could not connect. Please try again or email douglas@legacyai.space.';

// The send step on /intake/. The confirmation line belongs to the picks that were sent: it goes when the picks change,
// and it comes back if the visitor opens a second review of the same picks and closes it without sending.
export function intakeSender({ button, status, picked, serviceNames = [], requestLead }) {
  let round = 0, confirmation = '', busy = false;
  return {
    picksChanged() { confirmation = ''; status.textContent = ''; },
    async send() {
      if (busy) return null;
      const brief = intakeBrief(picked(), serviceNames, round);
      if (!brief) return null;
      busy = true; button.disabled = true; status.textContent = '';
      try {
        const receipt = await requestLead({
          key: brief.key, purpose: 'Pain intake: what hurts and what matched', serviceIds: brief.serviceIds,
          // The visitor sees the attached services and can untick them, and nothing typed here is saved before they confirm.
          reviewServices: true, holdUntilConfirmed: true,
          title: 'Where should Douglas follow up?',
          intro: 'Send Douglas what you picked so the first conversation starts with the right pieces. Change anything below before you send it.',
          request: brief.request
        });
        if (receipt) { round += 1; confirmation = `Inquiry received (${receipt.id}). Douglas can reply by email.`; }
        status.textContent = confirmation;
        return receipt || null;
      } catch (error) { status.textContent = error?.message || UNREACHABLE; return null; }
      finally { busy = false; button.disabled = false; }
    }
  };
}
