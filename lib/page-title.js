import { activeSlug } from './company-record.js';

// The browser-tab title of the small pages behind emailed links. Legacy AI's own deployment
// keeps the titles it has; a client's page is named for what it is, never for Legacy AI.
export const pageTitle = (what, env = process.env) => activeSlug(env) === 'legacy-ai' ? `Legacy AI ${what}` : what.charAt(0).toUpperCase() + what.slice(1);
