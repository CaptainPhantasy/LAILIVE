// Stands in for the `pg` package inside the proving ground. The application's own
// database module (lib/concierge/database.js) and drizzle's node-postgres driver are
// loaded unchanged; only the wire underneath is swapped, from a network Pool to one
// in-memory PGlite. Results keep node-postgres shapes (rows, rowCount, text-protocol
// type parsing through pg-types), so code that works here reads rows the way it does
// against Neon.
import { EventEmitter } from 'node:events';
import types from 'pg-types';
import { PGlite } from '@electric-sql/pglite';

export const pglite = new PGlite();

// PGlite is one connection. A pool hands out many, so every borrower waits its turn:
// a transaction holds the line from connect() to release(), exactly one at a time.
let line = Promise.resolve();
const takeTurn = () => {
  let done;
  const previous = line;
  line = new Promise(resolve => { done = resolve; });
  return previous.then(() => done);
};

const parserSets = new WeakMap();
let defaultParsers;
const parsersFor = custom => {
  const build = lookup => { const set = {}; for (let oid = 16; oid < 6000; oid++) set[oid] = value => lookup(oid)(value); return set; };
  if (!custom?.getTypeParser) return defaultParsers ||= build(oid => types.getTypeParser(oid, 'text'));
  if (!parserSets.has(custom)) parserSets.set(custom, build(oid => custom.getTypeParser(oid, 'text')));
  return parserSets.get(custom);
};

async function run(config, values) {
  const text = typeof config === 'string' ? config : config.text;
  const params = values ?? (typeof config === 'object' ? config.values : undefined) ?? [];
  const options = { rowMode: config?.rowMode === 'array' ? 'array' : 'object', parsers: parsersFor(config?.types) };
  // node-postgres sends a parameterless query over the simple protocol, which accepts
  // several statements at once and answers with the last result.
  let result;
  try { result = params.length ? await pglite.query(text, params, options) : (await pglite.exec(text, options)).at(-1) || { rows: [], fields: [], affectedRows: 0 }; }
  catch (error) { delete error.queryOptions; throw error; }
  const command = (text.trim().match(/^[a-z]+/i)?.[0] || '').toUpperCase();
  const rowCount = ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(command) ? (result.affectedRows ?? 0) : result.rows.length;
  return { command, rowCount, rows: result.rows, fields: (result.fields || []).map(field => ({ name: field.name, dataTypeID: field.dataTypeID })) };
}

class Client extends EventEmitter {
  constructor(done) { super(); this.done = done; }
  query(config, values) { return run(config, values); }
  release() { const done = this.done; this.done = null; done?.(); }
}

export class Pool extends EventEmitter {
  constructor(options = {}) { super(); this.options = options; this.totalCount = 1; this.idleCount = 1; this.waitingCount = 0; }
  async query(config, values) { const done = await takeTurn(); try { return await run(config, values); } finally { done(); } }
  async connect() { return new Client(await takeTurn()); }
  async end() {}
}

export { types };
export default { Pool, Client, types };
