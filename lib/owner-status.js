import { loadCompanyRecord, trustedCompanyName } from './company-record.js';
import { ownDeployment } from './brand.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// What the owner workspace can honestly say about the scheduled work and the
// assistant connection. It reports configuration, not delivery of any message.
// It also names the company this workspace belongs to and its receptionist, from that company's
// own record; a client's workspace whose record is missing or unreadable is told neither,
// never another company's.
export function createOwnerStatusHandler({ getDb, requireOwner, env = process.env } = {}) {
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      const keyName = env.ELEVENLABS_API_KEY ? 'ELEVENLABS_API_KEY' : env.ElevenLabs_API_Key ? 'ElevenLabs_API_Key' : null;
      const record = getDb ? await loadCompanyRecord({ getDb, env }) : null, name = record ? trustedCompanyName(record) : '';
      return json({
        company: { name, receptionist: name ? String(record.receptionist?.name || '').trim() : '' },
        // A client's workspace is its whole copy; its website lives elsewhere, or nowhere yet.
        ...(ownDeployment(env) ? {} : { website: /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(record?.company?.domain || '') ? `https://${record.company.domain}/` : '' }),
        ...(env.TEST_MAIL_TO ? { practiceMailTo: String(env.TEST_MAIL_TO).trim() } : {}),
        digest: { slots: ['noon', 'evening'], times: ['12:00', '18:00'], timezone: 'America/Indianapolis', delivery: 'email' },
        assistant: {
          conversationsConnected: Boolean(keyName && env.ELEVENLABS_AGENT_ID),
          keyName,
          agentConfigured: Boolean(env.ELEVENLABS_AGENT_ID),
          model: env.ASSISTANT_MODEL || 'deepseek/deepseek-v4.1-flash-1214',
        },
      });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The workspace status could not be loaded.' }, status);
    }
  };
}
