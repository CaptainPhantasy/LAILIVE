import * as webauthn from '@simplewebauthn/server';
import { getVercelOidcToken } from '@vercel/oidc';
import { getDb } from '../../lib/concierge/database.js';
import { createSignIn } from './sign-in.js';
import { createInstallCaller } from './installs.js';

// The live pieces, put together once for every function in console/api.
export { getDb };
export const { handler: signIn, requireAdministrator, confirm } = createSignIn({ getDb, webauthn });
export const call = createInstallCaller({ identityToken: audience => getVercelOidcToken({ audience }) });
