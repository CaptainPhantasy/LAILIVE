# Customer texting

How one company's install texts its own customers. Every install works the same way, with its
own SignalWire project, number, keys, registration, agreements and settings; nothing is shared
between two companies and nothing goes through Zapier.

## Settings (on that company's own deployment)

| Setting | What it is |
|---|---|
| `FRONTDESK_PUBLIC_ORIGIN` | The install's own address, `https://...`. SignalWire reports back here. |
| `FRONTDESK_SMS_FROM` | The company's own texting number, `+1XXXXXXXXXX`. Setting it shows the agreement box on Book Online. |
| `SIGNALWIRE_SPACE_HOST`, `SIGNALWIRE_PROJECT_ID` | The company's own SignalWire space and project. |
| `SIGNALWIRE_API_TOKEN` | A key of that project with the Messaging permission. |
| `SIGNALWIRE_SIGNING_KEY` | That project's signing key; reports without its signature are refused. |
| `TEXTING_REGISTRATION_APPROVED` | `true` once the carriers approved this company's registration and the number is on it. |
| `FRONTDESK_CUSTOMER_SMS_ENABLED` | `true` when the owner says customer texts may go out. |
| `CRON_SECRET` | Lets the hourly schedule send what waited for the first texting hour. |

Name and phone come from the company's own record: `business.legal_name` and
`routing.public_phone` in its settings. Without a public phone, the texting number stands in.

## The hours texts go out

The owner picks them, in whole hours; every install starts at 9 AM to 8 PM Indiana time. They
are a choice, not a law. Signed in as the owner, `GET /api/owner/texting-hours` reads them and
`POST { "opens": 7, "closes": 20 }` changes them, and `/texting-terms/` shows the new hours within
five minutes. A confirmation asked for outside them waits for the first hour (it leaves about 11
minutes past). An "on the way" text outside them is not sent, and the job page says so.

If sales texts are ever added, federal rules keep those to 8 AM to 9 PM where the person is
(47 CFR 64.1200(c)(1)). Do not send them on these hours alone.

## Off, and off again

Unless both switches are `true` and every SignalWire setting is present, nothing is sent and
nothing is queued. To stop texting at once, set `FRONTDESK_CUSTOMER_SMS_ENABLED` to `false` and
redeploy. Agreements and STOPs are recorded either way.

## What is kept

- `legacy_text_consent`: every agreement and STOP, in order, never edited. The newest decides.
- `legacy_text_outbox`: every text, its state, and SignalWire's status and reason code.

A text marked `unknown` may or may not have arrived: it is never sent again by itself.
Code 21717 means the number is not on an approved registration.
