import { createGateway } from 'ai';
import { isPractice } from './practice.js';

// Every request carries the company's name for the Gateway's spend report
// (vercel.com/docs/ai-gateway/observability-and-spend/custom-reporting).
// AI_GATEWAY_REPORTING=off sends neither header.
export function reportingHeaders(env = process.env) {
  if (String(env.AI_GATEWAY_REPORTING || '').toLowerCase() === 'off') return {};
  return { 'ai-reporting-user': 'legacy-ai', 'ai-reporting-tags': 'site:legacyai.space' };
}

export function createAppGateway(env = process.env, options = {}) {
  // The practice copy never spends: no model can be reached from it.
  if (isPractice(env)) return () => { throw new Error('The practice copy uses made-up answers.'); };
  // In the pinned SDK, an empty explicit key skips the environment key and
  // selects Vercel's request-scoped OIDC credential. Local runs keep their key.
  return createGateway({ ...options, headers: { ...reportingHeaders(env), ...(options.headers || {}) }, apiKey: env.VERCEL ? '' : env.AI_GATEWAY_API_KEY });
}

// Single source of truth for the Gateway provider options every model call
// sends. `caching: 'auto'` has the Gateway place the prompt-cache breakpoints
// providers such as Anthropic require; providers that cache implicitly ignore
// it. Extra Gateway keys, such as the Board's fallback `models`, merge in here.
// `feature` adds a `feature:<name>` reporting tag (merged with the website's own tag).
export function gatewayProviderOptions({ gateway = {}, feature = '' } = {}) {
  const tags = /^[a-z0-9-]{2,40}$/.test(feature) ? [`feature:${feature}`] : [];
  return { gateway: { caching: 'auto', ...(tags.length ? { tags } : {}), ...gateway } };
}
