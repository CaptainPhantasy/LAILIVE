// Asking this browser for a passkey (Face ID, Touch ID or a YubiKey), and saying in
// plain words what happened when it does not go through.
const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
const text = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const passkeysWork = () => typeof PublicKeyCredential === 'function' && Boolean(navigator.credentials);

function plain(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return new Error('The passkey step was closed or took too long. Try again when you are ready.');
  if (error?.name === 'InvalidStateError') return new Error('That device or security key already has a passkey for the console.');
  if (error?.name === 'SecurityError') return new Error('Passkeys only work at the console\'s own address. Open it there and try again.');
  return new Error('This browser could not use a passkey. Try again, or use another device.');
}

// A browser does not say why it turned a security key away, so both reasons are named.
const keyRefused = () => new Error('The key was not added. Either the step was closed or took too long, or this key is an older kind that cannot sign in here. It has to be a FIDO2 key that can check a PIN: the YubiKey 5 series and newer Security Keys can, the YubiKey 4 and NEO cannot.');

export async function createPasskey(options, { securityKey = false } = {}) {
  let made;
  try {
    made = await navigator.credentials.create({ publicKey: {
      ...options, challenge: bytes(options.challenge), user: { ...options.user, id: bytes(options.user.id) },
      excludeCredentials: (options.excludeCredentials || []).map(item => ({ ...item, id: bytes(item.id) })),
    } });
  } catch (error) { throw securityKey && !['InvalidStateError', 'SecurityError'].includes(error?.name) ? keyRefused() : plain(error); }
  return {
    id: made.id, rawId: text(made.rawId), type: made.type, clientExtensionResults: made.getClientExtensionResults(), authenticatorAttachment: made.authenticatorAttachment || undefined,
    response: { clientDataJSON: text(made.response.clientDataJSON), attestationObject: text(made.response.attestationObject), transports: made.response.getTransports?.() || [] },
  };
}

export async function touchPasskey(options) {
  let used;
  try {
    used = await navigator.credentials.get({ publicKey: {
      ...options, challenge: bytes(options.challenge),
      allowCredentials: (options.allowCredentials || []).map(item => ({ ...item, id: bytes(item.id) })),
    } });
  } catch (error) { throw plain(error); }
  return {
    id: used.id, rawId: text(used.rawId), type: used.type, clientExtensionResults: used.getClientExtensionResults(), authenticatorAttachment: used.authenticatorAttachment || undefined,
    response: { clientDataJSON: text(used.response.clientDataJSON), authenticatorData: text(used.response.authenticatorData), signature: text(used.response.signature), userHandle: used.response.userHandle ? text(used.response.userHandle) : undefined },
  };
}
