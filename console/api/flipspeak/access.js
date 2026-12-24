import { createFlipspeakAccessHandler, createVercelOidcVerifier } from '../../../lib/flipspeak-access.js';
import { getDb } from '../../lib/wire.js';

// Asked only by the FlipSpeak app, which proves itself with its own identity token.
export default { fetch: createFlipspeakAccessHandler({ getDb, verifyCaller: createVercelOidcVerifier() }) };
