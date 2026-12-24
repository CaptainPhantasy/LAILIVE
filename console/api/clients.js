import { createClientsHandler } from '../lib/clients.js';
import { getDb, requireAdministrator } from '../lib/wire.js';
export default { fetch: createClientsHandler({ getDb, requireAdministrator }) };
