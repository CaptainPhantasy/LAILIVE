import { createHealthHandler } from '../lib/installs.js';
import { call, getDb, requireAdministrator } from '../lib/wire.js';
export default { fetch: createHealthHandler({ getDb, requireAdministrator, call }) };
