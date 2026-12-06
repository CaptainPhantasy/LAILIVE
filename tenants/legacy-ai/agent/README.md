# Darla — Legacy AI's phone receptionist

Everything that makes Darla *Darla* is in this folder. Change a file here, run `npm test`, open a pull request; the merge deploys her.

```mermaid
flowchart LR
  subgraph folder["tenants/legacy-ai/agent/"]
    config["agent.config.js<br/>names · hours · voice · model<br/>word lists · call limit · on/off switches"]
    prompts["prompts/*.md<br/>what she is told, in order"]
    knowledge["knowledge.md<br/>what she can look up"]
  end
  record["Company record in /admin<br/>(name, greeting, hours, company)"]
  loader["lib/agent-profile.js<br/>checks the folder"]
  build["lib/receptionist-concierge.js<br/>builds the agent"]
  sw["SignalWire<br/>runs the call"]
  config --> loader
  prompts --> loader
  knowledge --> loader
  loader --> build
  record -- "overrides, no deploy" --> build
  build -- "SWML at /api/receptionist-agent" --> sw
```

## What each file does

| File | What it holds | Edit it when |
|---|---|---|
| `agent.config.js` | Names, greeting (and whether callers can talk over it), time zone, hours (which also set the booking window), the one-sentence message notice, what she says while tools run, languages and voice, model, pronunciations, mishearing fixes, the confirmation-check questions, the call limit, and the feature switches. Every line is commented. | You want her to sound, hear or behave differently. |
| `prompts/1-receptionist.md` | Her main prompt (identity, what she knows, sayings, call flow). | You change what she says about the business. |
| `prompts/2-saving-a-message.md` | How she takes a message for Douglas. `{{inquiryNotice}}` is the consent wording she reads. | You change the message-taking rules. |
| `prompts/3-appointments.md` | Appointment rules. `{{hours}}` and `{{bookingRules}}` are filled in by the code. | You change appointment wording. |
| `prompts/3a-booking-on.md` | Booking rules while the calendar is live. `{{bookingWindow}}` is her stated hours. | You change booking wording. |
| `prompts/3b-booking-paused-custom-hours.md` | What she does when the hours can't be read as one day range and one time range. | Rarely. |
| `prompts/4-caller-number.md` | Confirm the caller ID and save the confirmed number. On with `features.callerNumber`. | |
| `prompts/5-returning-caller.md` | Use the last call's summary, never read back personal details. On with `features.returningCallers`. | |
| `prompts/6-call-summary.md` | The call report after each call, as JSON fields (summary, name, callback number, email, need, urgency, saved, booked), laid out as lines in the report email. | You want other fields. |
| `prompts/7-call-limit-wrap-up.md` | What she is told when the call hits its time limit. | |
| `knowledge.md` | The text her search tool looks through (3 results per search). Pinned by `knowledge.sha256`. | The website or catalog changes. Run `npm test`; it prints the new hash to paste into the config. |

## The nine upgrades (2026-12-03) and where each lives

| Upgrade | Where | Switch |
|---|---|---|
| Confirmation check before save or book | `confirmationCheck` in the config | `features.confirmationCheck` |
| Caller's number confirmed and saved | `prompts/4-caller-number.md`, `save_request`'s `phone` | `features.callerNumber` |
| Returning callers | `prompts/5-returning-caller.md`, `lib/caller-history.js` | `features.returningCallers` |
| Pronunciation | `pronunciations` in the config | (empty list = off) |
| Mishearings | `mishearings` in the config | (empty list = off) |
| 20-minute call limit | `callLimit` in the config | |
| Calendar first | `book_appointment` starts off; open slots switch it on | `features.calendarFirst` |
| Email backup model | `lib/gateway.js` (`OWNER_EMAIL_FALLBACK_MODELS` to change, `none` to turn off) | env |
| Spend per tenant | `lib/gateway.js` (`TENANT_SLUG`; `AI_GATEWAY_REPORTING=off` to stop) | env |

## Built on (2026-12-03)

The agent is the SignalWire SDK's `AgentBase` (3.18.0), not the deprecated ConciergeAgent prefab. Tools: `check_availability` (a date only), `book_appointment` (email or callback number), `save_request`, the knowledge search, and SignalWire's `check_time`. Turn timing is SignalWire's default.

## Rules that hold whatever you edit

- The phone line answers from this folder only when `DARLA_LIVE_AGENT_ENABLED=true` in production and the number points at `/api/receptionist-agent` (see `docs/reference/darla-live-agent.md`).
- `{{name}}` placeholders must be known names, or the tests fail. `${global_data.x}` placeholders are SignalWire's and are filled during the call.
- With every feature switched off and the word lists and call limit removed, the test suite proves she renders exactly what she did before this folder existed (`test/darla-nine.test.js`).
