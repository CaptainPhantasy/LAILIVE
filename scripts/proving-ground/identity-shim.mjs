// Stands in for @vercel/oidc inside the local console: the same claims Vercel puts in a
// production token, signed with a key that exists only for this run.
import { SignJWT, importJWK } from 'jose';

export async function getVercelOidcToken({ audience }) {
  const { jwk, issuer, projectId } = JSON.parse(process.env.WALK_SIGNING_KEY);
  return new SignJWT({ project_id: projectId, environment: 'production' }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('1h').sign(await importJWK(jwk, 'RS256'));
}
