# The console's own install

One console for the administrator, one separate install for each client. The console holds the
client list and how far each client's setup has got. It holds no customer of any client and no
key to any client. Turning the console off changes nothing for a client.

## Settings

The console's project (root directory `console`, same repository):

| Setting | What it is |
|---|---|
| `DATABASE_URL` | The console's own database. Never a client's. |
| `CONSOLE_SETUP_CODE` | A phrase of at least 16 characters the administrator makes up and types in himself. It allows one passkey to be added, once. A new phrase works once again. Mark it Sensitive. |
| `CONSOLE_ORIGIN` | Only when the address is not the project's production address, for example a domain of its own. Passkeys belong to one address, so changing it means making new ones. |

Secure Backend Access (OIDC) must be on for the console's project, with the team issuer; it is
how the console proves who it is.

Each client's install:

| Setting | What it is |
|---|---|
| `CONSOLE_PROJECT_ID` | The console's project id (`prj_…`). Not a secret. |
| `CONSOLE_ISSUER` | `https://oidc.vercel.com/<team>`. Not a secret. |

Each install also has its own `RECEPTIONIST_SESSION_SECRET` (24 characters or more, a new one
for every install, never copied). A sign-in made at one install is then worth nothing at another.

`NEON_AUTH_BASE_URL` is only for an install that still uses the older token sign-in. Leave it
unset on a new install and that way in is off.

With either one missing, the door is closed: every administrator address answers 404, and a
visit already under way stops at its next request.

## Opening a client

1. The administrator presses Open and confirms with a passkey. A sign-in alone is not enough.
2. The console's server sends the client's install an identity token made out to that company at
   that address (`easy-street:<short name>:<host>`), good for that install only.
3. The install checks the signature, the issuer, the project and that it is the console's
   production deployment. It writes the visit into `legacy_administrator_visits`, then answers
   with a one-time pass and keeps only its fingerprint. No record, no pass.
4. The browser hands the pass to the install in the body of a form. It works once, within a
   minute, and starts a one-hour session marked `administrator`.
5. Each request in that session checks the visit is still open. The owner reads every visit on
   `/company/#visits` and can end one. Signing out ends it too.

The administrator cannot change the owner's password or phone PIN. Payment settings changed
during a visit are recorded as changed by the administrator. Once the owner's contacts are saved, only the owner
can change them. Links to documents handed out during a visit stop working when it ends.

Whoever holds the hosting and database accounts can reach an install without this door. The
visits list records use of the door, not of those accounts.

## Security keys

A key has to be able to store a passkey and check a PIN or fingerprint (FIDO2). The YubiKey 5
series and newer Security Keys can. A key that only does the older U2F, such as the YubiKey 4 or
NEO, cannot: the browser turns it away, the server would too, and the page says so.

## Undo

- Close the door at one client: clear `CONSOLE_PROJECT_ID` there and redeploy.
- Remove this release from a client: revert its merge. The two new tables stay behind unused.
- Remove the console: delete its hosting project and database. No client notices.
