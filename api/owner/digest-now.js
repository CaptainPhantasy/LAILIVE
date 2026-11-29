import { assistantHandlers } from '../../lib/assistant-runtime.js';
import { digestSlot } from '../../lib/assistant.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';

const requireOwner = createOwnerAuth();

// The owner can request the same digest the noon/6 pm cron sends. The internal
// call carries the cron secret, so the digest keeps one authorization path and
// the manual send bypasses the once-per-slot limit.
export default {
  async fetch(request) {
    const headers = { 'Cache-Control': 'no-store' };
    try {
      if (request.method !== 'POST') return Response.json({ error: 'POST required.' }, { status: 405, headers });
      await requireOwner(request);
      const secret = process.env.CRON_SECRET;
      if (!secret) return Response.json({ error: 'Manual digest is not configured.' }, { status: 503, headers });
      // Label the manual digest with the current slot; outside noon/6 pm it is
      // the evening digest, matching the on-demand email the owner expects.
      const requested = new URL(request.url).searchParams.get('slot');
      const slot = requested === 'noon' || requested === 'evening' ? requested : (digestSlot(new Date()) || 'evening');
      const internal = new Request(`https://internal/api/owner/digest?force=1&slot=${slot}`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
      const result = await assistantHandlers.digest(internal);
      return new Response(await result.text(), { status: result.status, headers });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return Response.json({ error: status === 401 || status === 403 ? error.message : 'The digest could not be sent.' }, { status, headers });
    }
  },
};
