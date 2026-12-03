import { createFlipspeakAccessHandler, createVercelOidcVerifier } from '../../lib/flipspeak-access.js';
import { getDb } from '../../lib/concierge/database.js';

// Asked only by the FlipSpeak app, which proves itself with its Vercel OIDC token.
export default { fetch: createFlipspeakAccessHandler({ getDb, verifyCaller: createVercelOidcVerifier() }) };
