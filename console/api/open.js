import { createOpenHandler } from '../lib/installs.js';
import { call, confirm, getDb, requireAdministrator } from '../lib/wire.js';
export default { fetch: createOpenHandler({ getDb, requireAdministrator, confirm, call }) };
