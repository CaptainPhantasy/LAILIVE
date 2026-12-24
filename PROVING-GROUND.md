# Proving ground

A local, signed-in copy of the whole legacyai.space application with labelled test
data. It exists so a person can work through every owner surface the way the owner
would (read an inquiry, write a quote, approve it, read what the customer received,
run the scheduled jobs) without touching production or a real inbox.

## Start it

```
npm run proving-ground
```

It listens on `http://127.0.0.1:4390` (loopback only). The terminal prints the three
addresses and the test owner's password for that run:

| Address | What it is |
|---|---|
| `/owner/` | The owner workspace. Sign in with the password from the terminal. |
| `/company/` | Company details, the monthly report and administrator visits. The same sign-in opens it. |
| `/admin/` | The older platform console. The same sign-in opens it. |
| `/__proving/` | Captured mail, scheduled jobs you can run by hand, and the log of outside calls. |

A different port: `node scripts/proving-ground/server.mjs 4391`. Stop it with Ctrl+C;
everything it held is gone.

## With the console beside it

```
npm run proving-ground:console
```

Starts the console (`http://localhost:4400`) and two client installs (`4401`, seeded; `4402`,
a made-up company with nothing in it yet), each its own process with its own in-memory
database. The terminal prints the set-up phrase and both owners' passwords for that run. The
clients' https addresses are answered locally, and the identity token the host would sign is
signed with a key made for the run. Passkeys work because browsers treat `localhost` as safe.

## What is real and what is swapped

Real, loaded unchanged: every page in `dist/`, the owner and console bundles (built
the way `build-vercel.mjs` builds them), every `api/**/*.js` function, all of `lib/`,
and the routing and response headers in `vercel.json`.

Swapped, at the edges only:

- **Database.** The `pg` package is replaced by an in-memory PGlite
  (`scripts/proving-ground/pg-shim.mjs`) through a Node module hook. The real
  `lib/concierge/database.js` and drizzle's node-postgres driver still run, so the
  application's own SQL and table creation are what you are testing. Rows come back in
  node-postgres shapes (counts as strings, `rowCount`, multi-statement queries).
- **Mail.** Every send (Resend, and the Zapier owner webhook fallback) is captured and
  never delivered. `/__proving/` shows each message as the recipient would see it, with
  the plain text beside it and attachments (the PDFs) one click away.
  `GET /__proving/mail` is the same list as JSON.
- **Outside services.** SignalWire, Stripe, Hostinger, Zapier, Pinecone, ElevenLabs
  and any other host answer `"<Service> is not connected in proving ground"`. Each
  attempt is logged in the terminal and on `/__proving/`, and the page you were on
  shows a notice, so a step that needed one fails where you can see it. The same
  holds for code that does not use `fetch`: a native socket (TLS, HTTPS, HTTP/2) or a
  DNS lookup for anything but this machine is refused before it opens and logged the
  same way. Competitor research and the monitor's certificate check are the two that
  do this today. UDP is not intercepted; nothing in the application uses it.
- **AI.** If `AI_GATEWAY_API_KEY` is already in the shell that starts the proving
  ground, AI calls use it. If not, AI actions fail with
  `AI not connected in this proving ground` (see below for what that blocks). The
  proving ground never looks for a key. Without one it sets an unsigned placeholder
  token, so each AI route gets as far as its Gateway request and the refusal shows on
  the page, instead of the route's own "missing configuration" error.
- **Secrets and address.** The session, cron and webhook secrets are random on every
  run. The application believes it is deployed at `https://proving-ground.invalid`;
  the server translates that address to the local one in pages, redirects and
  captured mail, so a link that escaped translation leads nowhere, never to production.
- **Settings from your shell.** Database, mail, phone, payment and deployment settings
  are removed from the process before the application loads, whatever the shell had.

## Test data

Created at start, mostly by calling the application's own routes (public inquiry
form, front desk actions, the owner's new-document form, the platform console):

- Owner: Douglas (test), `douglas.test@example.test`, for Legacy AI; three more test
  companies in the console, one archived.
- Three customers, each with an inquiry; a follow-up plan with one step due.
- Three jobs; a review request waiting for approval and one approved nine days ago.
- A quote waiting for review, a quote already sent, and an invoice sent and nine days late.
- Recent calls and messages, one booking, and last month's calls for the value report.

Rows that only time can produce (the late invoice, the old review request, last
month's calls) are aged with SQL in `scripts/proving-ground/seed.mjs`, each with a
comment saying so. Mail produced while seeding is marked "seed" on the mail page.

## Scheduled jobs

`/__proving/` lists the paths in `vercel.json`'s cron list. "Run now" calls the route
the way Vercel Cron does (GET with the cron secret) and links the mail it produced.
The digest only sends at noon and 6 pm Indianapolis time; put `force=1&slot=noon` in
its query box to send one now.

## Without an AI key

These need the AI Gateway and answer with the visible notice instead:
the owner's personal assistant, "Prepare a reply draft" on an inquiry, competitor
research, website chat (Darla), Board memos, seasonal and content drafts, and owner
email intake. Everything else (documents, invoices, mail, jobs, reviews, follow-ups,
monitoring, the value report, the console) works without it.

## For another agent or script

`POST /__proving/call` with `{ "path": "/api/...", "method": "POST", "as": "cron" |
"frontdesk" | "mail-webhook", "body": { ... } }` calls an application route with the
matching server-held secret and returns the status, body and the ids of any mail it
produced. The secret itself is never returned.

## Limits

- One database connection: a transaction holds it until it ends, so two requests
  cannot interleave inside one. Production has a pool of five.
- No phone calls or texts can be placed, so the phone receptionist's live paths are
  not exercised here.
- The monitor checks this copy, not production: its two page checks are answered
  here. Its certificate check fails with "not connected", because a loopback server
  has no certificate, and its service checks report "not connected" for the same
  reason. Both are the truth about this copy, not about production.
- Buttons in captured HTML mail open in a new tab, because the pages they lead to
  refuse to be shown inside a frame.

## Tests

`test/proving-ground.test.js` (routing, headers, the outside-world stub) runs with the
main suite, in `npm test` and in the Vercel build (`npm run test:build`).

`test/proving-ground/run.test.js` (one full boot: seed, sign in, read the captured
quote and its PDF, run a scheduled job) runs on its own after the main suite in
`npm test`, or alone with `npm run test:proving-ground`. The Vercel build does not run
it: the proving ground is never deployed, and a whole-application boot with a listening
server should not be able to hold up a production deploy.

The server answers every request with `Connection: close` (changed 2026-12-03). Before
that, a caller kept waiting more than five seconds between two requests could get
`read ECONNRESET` on the second one.
