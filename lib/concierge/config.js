// Public provider endpoint; no credentials are stored here.
// Unset means the older token sign-in is off: an install must never accept another one's.
export const authBase = process.env.NEON_AUTH_BASE_URL || '';
// The owner explicitly named this sole sign-in identity.
export const ownerEmail = 'douglastalley1977@gmail.com';
export const model = process.env.CONCIERGE_MODEL || 'anthropic/claude-sonnet-4.6';
