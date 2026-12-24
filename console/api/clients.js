import { createClientsHandler } from '../lib/clients.js';
import { confirm, getDb, requireAdministrator } from '../lib/wire.js';
export default { fetch: createClientsHandler({ getDb, requireAdministrator, confirm }) };
