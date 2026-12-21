# Darla on the code-built agent (SignalWire SDK 3.18.2)

Recorded 2026-12-02. This replaces the SignalWire dashboard script with the agent in this
repository, so what answers the phone is reviewed, tested and versioned with the app.

## What the code serves

- `POST https://legacyai.space/api/receptionist-agent` (SignalWire basic auth `receptionist:RECEPTIONIST_WEBHOOK_SECRET`)
  renders Darla from her folder, `tenants/legacy-ai/agent/` (config, prompts, knowledge; see its README):
  the knowledge search, `save_request`, `check_availability` and `book_appointment`, on the model named by `ai_model`.
- **Since 2026-12-03:** a confirmation check (SignalWire semantic gate) before a save or booking; the
  caller ID confirmed and saved with a request; the last call's summary for a returning number; spoken
  pronunciations and mishearing fixes; a 20-minute call limit with a polite wrap-up; booking switched on
  only after real open slots come back. Each has a switch in `agent.config.js`.
- **Since the AgentBase rebuild (2026-12-03):** off the deprecated ConciergeAgent prefab; SignalWire's default turn
  timing; fillers while tools run; the greeting can't be talked over; Indianapolis time zone; booking inside her
  stated hours (8am–5pm) with an email or a callback number; a one-sentence message notice where a call-back
  request counts as yes; her own same-day and "30-minute call" lines; a structured call report. Owner line:
  several dictations per call, quick questions answered, and `OWNER_TRUSTED_NUMBERS` (E.164, comma separated)
  for numbers besides the owner mobile that may reach the PIN prompt.
- **Model.** `gpt-5.4-mini` unless `DARLA_AI_MODEL` names another (`model@provider` allowed).
  SignalWire runs the conversation on its own supported models and has no setting for a customer
  endpoint or API key; an unlisted name (DeepSeek included) silently runs as `gpt-4o-mini`
  (signalwire.com/docs/swml/reference/ai/prompt, read 2026-12-02). On that list gpt-5-mini/nano shut
  down 2026-12-11 and gpt-4o-mini 2027-01-14; gpt-5.4-mini has no shutdown announced. SignalWire's
  AI agent rate is flat per minute with LLM tokens included, so the model does not change the bill.
  DeepSeek Flash (via the Vercel AI Gateway) is the default writer behind the Board, content and
  review-response tools; voice reports and email intake use whatever `VOICE_REPORT_MODEL` /
  `OWNER_EMAIL_MODEL` name.
- **Matches the dashboard script (2026-12-20).** Read in the SignalWire dashboard that day: the live script
  records every receptionist caller (mp3, stereo, beep) and offers urgent existing-client callers a transfer to the
  owner mobile (15-second ring, back to Darla on no answer). The code agent now does both: `record_call` with a
  beep up to the call limit, and `emergency_transfer`, which connects to the owner mobile from the business line
  and returns the caller to Darla, who takes the urgent message, if he does not pick up. It keeps the right
  greeting ("Legacy AI ... the AI receptionist"; the dashboard script still says "Legacy Solutions ... SI
  receptionist"), a named model (the script names none), and no password in any address she reads.
- **Owner door.** A call from the owner's mobile hears a keypad-only prompt (no speech settings, so
  digits are never transcribed or given to a model). Digits and `#` transfer to `/api/frontdesk/owner`,
  which checks the PIN (3 tries a call, 20 a day) and returns owner mode. Silence or `*` goes to
  the receptionist. Caller ID alone never opens owner mode.
- **Owner mode** is rendered by the SDK (`lib/darla-owner-agent.js`): a sectioned prompt, the named
  model, and `save_owner_draft` with its full schema (kind, wording, recipient, line items, kit fields)
  posting to a call-bound 10-minute session URL.
- **Call reports.** The end-of-call summary posts to `/api/frontdesk/message`, the handler the
  dashboard agent used, so the owner keeps getting the call report email and text.

## Switches

| Setting | Effect |
|---|---|
| `DARLA_LIVE_AGENT_ENABLED=true` (production) | The route answers. Unset, it returns 503 and nothing changes. |
| `DARLA_AI_MODEL` | Optional model override; malformed values fall back to the default. |
| `FRONTDESK_PUBLIC_ORIGIN` | Public origin, default `https://legacyai.space`. |
| `RECEPTIONIST_WEBHOOK_SECRET`, `RECEPTIONIST_SESSION_SECRET` | Existing; at least 32 characters each. |

## Cutover (needs the owner's yes; changes the live phone number)

1. Set `DARLA_LIVE_AGENT_ENABLED=true` for production and redeploy.
2. Check the route renders: a signed POST returns 200 with `answer, record_call, ai`, `ai_model` and `emergency_transfer`.
3. In SignalWire, point (812) 412-3454's call handler at an external SWML URL:
   `https://legacyai.space/api/receptionist-agent` with basic auth `receptionist` and the webhook secret.
   Keep the dashboard script as it is, so step 5 is one setting.
4. Acceptance calls (the owner places them): one from another phone (greeting, a question, a saved
   request, a call report email); one from the owner's mobile (PIN prompt, a short field report, the
   review email).
5. Rollback: point the number back at the dashboard script, then set the flag back to false.
