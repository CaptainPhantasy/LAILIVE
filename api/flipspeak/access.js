import { createFlipspeakAccessHandler, createVercelOidcVerifier } from '../../lib/flipspeak-access.js';
import { getDb } from '../../lib/concierge/database.js';
import { ownSiteOnly } from '../../lib/own-site-only.js';

// Asked only by the FlipSpeak app, which proves itself with its Vercel OIDC token.
export default { fetch: ownSiteOnly(createFlipspeakAccessHandler({ getDb, verifyCaller: createVercelOidcVerifier() })) };
