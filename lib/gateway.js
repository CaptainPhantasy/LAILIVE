import { createGateway } from 'ai';

// Spend per client (Easy Street). Every request through the app's Gateway
// carries the tenant as the reporting user and a `tenant:<slug>` tag, sent as
// the Gateway's ai-reporting-user / ai-reporting-tags headers so each call site
// is covered without touching it. The Gateway's spend report can then be
// grouped by user or tag (vercel.com/docs/ai-gateway/observability-and-spend/
// custom-reporting). AI_GATEWAY_REPORTING=off sends neither header.
export function tenantReportingHeaders(env = process.env) {
  if (String(env.AI_GATEWAY_REPORTING || '').toLowerCase() === 'off') return {};
  const raw = String(env.TENANT_SLUG || 'legacy-ai').trim().toLowerCase();
  const slug = /^[a-z0-9-]{2,40}$/.test(raw) ? raw : 'legacy-ai';
  return { 'ai-reporting-user': slug, 'ai-reporting-tags': `tenant:${slug}` };
}

export function createAppGateway(env = process.env, options = {}) {
  // In the pinned SDK, an empty explicit key skips the environment key and
  // selects Vercel's request-scoped OIDC credential. Local runs keep their key.
  return createGateway({ ...options, headers: { ...tenantReportingHeaders(env), ...(options.headers || {}) }, apiKey: env.VERCEL ? '' : env.AI_GATEWAY_API_KEY });
}

// Single source of truth for the Gateway provider options every model call
// sends. `caching: 'auto'` has the Gateway place the prompt-cache breakpoints
// providers such as Anthropic require; providers that cache implicitly ignore
// it. Extra Gateway keys, such as the Board's fallback `models`, merge in here.
// `feature` adds a `feature:<name>` reporting tag (merged with the tenant tag).
export function gatewayProviderOptions({ gateway = {}, feature = '' } = {}) {
  const tags = /^[a-z0-9-]{2,40}$/.test(feature) ? [`feature:${feature}`] : [];
  return { gateway: { caching: 'auto', ...(tags.length ? { tags } : {}), ...gateway } };
}

// The backup models for Darla's email work (reading, direct answers, research
// briefs). The Gateway tries them in order only when every provider for the
// primary model fails (vercel.com/docs/ai-gateway/models-and-providers/
// model-fallbacks), so they cost nothing unless one runs. Two other companies'
// models, so one provider's outage is covered. OWNER_EMAIL_FALLBACK_MODELS
// (comma separated) replaces the list; "none" turns backups off.
export const EMAIL_FALLBACK_MODELS = Object.freeze(['openai/gpt-5.4', 'google/gemini-3.1-pro-preview']);
export function emailFallbackModels(env = process.env, primary = '') {
  const configured = String(env.OWNER_EMAIL_FALLBACK_MODELS || '').trim();
  if (configured.toLowerCase() === 'none') return [];
  const list = configured ? configured.split(',').map(value => value.trim()).filter(value => /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) : [...EMAIL_FALLBACK_MODELS];
  return [...new Set(list)].filter(model => model !== primary).slice(0, 4);
}
