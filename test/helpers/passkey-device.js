// A passkey device made of code, for the tests: it makes a real P-256 key, builds the same
// bytes a phone or a YubiKey sends, and signs the challenge. The server under test checks
// them with the same library it uses in production.
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

const b64 = value => Buffer.from(value).toString('base64url');
const sha = value => createHash('sha256').update(value).digest();
// Just enough CBOR: integers, byte strings, text and maps.
const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
const cbor = value => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
};

export function createDevice({ origin, rpId = new URL(origin).hostname, transports = ['internal'], verifiesPerson = true } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const id = randomBytes(32);
  let counter = 0;
  const flags = extra => 0x01 | (verifiesPerson ? 0x04 : 0) | extra;
  const count = () => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(++counter); return bytes; };
  const client = (type, challenge, from) => Buffer.from(JSON.stringify({ type, challenge, origin: from, crossOrigin: false }));
  return {
    id: b64(id),
    create(options, { from = origin } = {}) {
      const key = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
      const data = Buffer.concat([sha(rpId), Buffer.from([flags(0x40)]), count(), Buffer.alloc(16), Buffer.from([0, id.length]), id, key]);
      return { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(client('webauthn.create', options.challenge, from)), attestationObject: b64(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]))), transports } };
    },
    touch(options, { from = origin } = {}) {
      const data = Buffer.concat([sha(rpId), Buffer.from([flags(0)]), count()]);
      const about = client('webauthn.get', options.challenge, from);
      const signature = createSign('SHA256').update(Buffer.concat([data, sha(about)])).sign(privateKey);
      return { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(about), authenticatorData: b64(data), signature: b64(signature) } };
    },
  };
}
