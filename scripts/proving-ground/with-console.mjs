// The console and two client installs side by side, each its own process and its own
// in-memory database, with made-up records only:
//
//   npm run proving-ground:console
//
// Client one is seeded like the ordinary proving ground. Client two is a made-up company
// with nothing in it yet, the way a new client's install starts. Everything is gone on exit.
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair } from 'jose';

const ISSUER = 'https://oidc.vercel.com/proving-ground';
const PROJECT = 'prj_ProvingGroundConsole01';
export const CLIENTS = [
  { slug: 'legacy-ai', name: 'Client one', address: 'https://proving-ground-one.vercel.app', seed: true },
  { slug: 'hilltop-plumbing', name: 'Hilltop Plumbing (test)', address: 'https://proving-ground-two.vercel.app', seed: false },
];

export async function startAll({ port = 4400, doors = true, log = () => {} } = {}) {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid: 'proving-ground' };
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'proving-ground', alg: 'RS256', use: 'sig' }] };
  const children = [];
  const launch = (role, options, env = {}) => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), [role], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => log(role, String(chunk).trimEnd()));
    child.once('message', message => (message.error ? reject(new Error(message.error)) : resolve({ ...message, child })));
    child.once('exit', code => reject(new Error(`${role} stopped (${code}).`)));
    child.send(options);
    children.push(child);
  });
  const clients = [];
  for (const [index, client] of CLIENTS.entries()) {
    const settings = { TENANT_SLUG: client.slug, VERCEL_PROJECT_PRODUCTION_URL: new URL(client.address).host, ...(doors ? { CONSOLE_PROJECT_ID: PROJECT, CONSOLE_ISSUER: ISSUER } : {}) };
    clients.push({ ...client, ...(await launch('client', { port: port + 1 + index, seed: client.seed, settings, jwks })) });
  }
  const setupPhrase = `${randomBytes(12).toString('base64url')}-test`;
  const consoleInstall = await launch('console', { port, setupPhrase, clients: clients.map(client => ({ address: client.address, local: client.origin })) }, { WALK_SIGNING_KEY: JSON.stringify({ jwk, issuer: ISSUER, projectId: PROJECT }) });
  return { console: consoleInstall, clients, setupPhrase, stop: () => { for (const child of children) child.kill(); } };
}

if (process.send && ['client', 'console'].includes(process.argv[2])) {
  process.once('message', async options => {
    try {
      if (process.argv[2] === 'console') {
        const { startConsole } = await import('./console-server.mjs');
        const { origin } = await startConsole(options);
        process.send({ origin });
      } else {
        const { start } = await import('./server.mjs');
        const answers = async url => (url.href === `${ISSUER}/.well-known/jwks` ? Response.json(options.jwks) : null);
        const ground = await start({ port: options.port, seed: options.seed, settings: options.settings, answers });
        process.send({ origin: ground.origin, password: ground.password });
      }
    } catch (error) { process.send({ error: String(error?.stack || error) }); }
  });
  process.once('disconnect', () => process.exit());
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = await startAll({ port: Number(process.argv[2] || 4400), log: (role, text) => console.log(`[${role}] ${text}`) });
  console.log(`\nConsole            ${all.console.origin}/`);
  console.log(`  Set-up phrase    ${all.setupPhrase}   (this run only)`);
  for (const client of all.clients) console.log(`${client.name.padEnd(18)} ${client.origin}/owner/   short name ${client.slug}, address ${client.address}\n  Owner password   ${client.password}   (this run only)`);
  console.log('');
  process.once('SIGINT', () => { all.stop(); process.exit(); });
}
