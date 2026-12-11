import { versionInfo } from '../lib/version.js';

// Which Easy Street version this deployment runs. Public on purpose: it holds only the
// version number, the short commit and the environment name, nothing about any client.
export default {
  fetch: request => request.method === 'GET' || request.method === 'HEAD'
    ? Response.json(versionInfo(), { headers: { 'Cache-Control': 'no-store' } })
    : Response.json({ error: 'GET required.' }, { status: 405 }),
};
