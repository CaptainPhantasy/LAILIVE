// Turns the pain points a visitor picked on /intake/ into the request the inquiry dialog shows
// for review. Nothing is sent from here; the visitor reads it, adds reply details and confirms.
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const MAX_ATTACHED = 3;
const bare = name => name.toLowerCase().replace(/^the /, '');

export function intakeBrief(pains, serviceNames = []) {
  const picked = pains.filter(pain => pain && typeof pain.text === 'string' && Array.isArray(pain.solutions));
  if (!picked.length) return null;
  const matched = [...new Set(picked.flatMap(pain => pain.solutions))];
  // Catalog ids come from the catalog's own names; picks that are not catalog services (the Board seats) stay in the text only.
  // The inquiry form attaches at most three services, so the first three matches are attached and every match stays in the text.
  const serviceIds = [...new Set(matched.map(name => serviceNames.find(known => bare(known) === bare(name))).filter(Boolean).map(slug))].slice(0, MAX_ATTACHED);
  const request = ['What hurts right now:', ...picked.map(pain => `- ${pain.text}`), '', 'What the intake page matched:', ...matched.map(name => `- ${name}`)].join('\n');
  return { key: `intake:${picked.map(pain => pain.id).sort().join(',')}`, request, serviceIds };
}
