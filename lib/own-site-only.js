import { ownDeployment } from './brand.js';

// Legacy AI's own public demonstrations (The Board, the website assistant, voice-to-report,
// the call-back demo). They speak as Legacy AI and spend its AI money, so on a client's
// deployment they are not there.
export const ownSiteOnly = (handler, env = process.env) => (request, ...rest) => ownDeployment(env)
  ? handler(request, ...rest)
  : Response.json({ error: 'Not found.' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
