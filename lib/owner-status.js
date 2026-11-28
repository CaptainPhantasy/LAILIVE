const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// What the owner workspace can honestly say about the scheduled work and the
// assistant connection. It reports configuration, not delivery of any message.
export function createOwnerStatusHandler({ requireOwner, env = process.env } = {}) {
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      const keyName = env.ELEVENLABS_API_KEY ? 'ELEVENLABS_API_KEY' : env.ElevenLabs_API_Key ? 'ElevenLabs_API_Key' : null;
      return json({
        digest: { slots: ['noon', 'evening'], times: ['12:00', '18:00'], timezone: 'America/Indianapolis', delivery: 'email' },
        assistant: {
          conversationsConnected: Boolean(keyName && env.ELEVENLABS_AGENT_ID),
          keyName,
          agentConfigured: Boolean(env.ELEVENLABS_AGENT_ID),
          model: env.ASSISTANT_MODEL || 'deepseek/deepseek-v4.1-flash-1017',
        },
      });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The workspace status could not be loaded.' }, status);
    }
  };
}
