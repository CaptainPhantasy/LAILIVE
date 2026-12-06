# Handoff: LAILIVE documents and email on the v2 templates

## Owner instructions
- 2026-12-02: Make LAILIVE's quotes, invoices, letters, field reports and every outgoing email use the v2 Legacy AI templates, live, proven with real output. Do it right the first time.
- 2026-12-02: Order: data model from the kit, then branded PDF and email, then the SignalWire SDK upgrade (3.6.0 to 3.18.0) so her owner tools fill the model.
- 2026-12-02: Ship on main, live, not a preview.
- 2026-12-02: Test output is sent from douglastalley1977@gmail.com and lands at douglas@floydslabs.com; the agent inspects it against the templates (Douglas does not review it).
- Standing: never email anyone without being asked. No calls or texts.

## Permissions
- Push to CaptainPhantasy/LAILIVE through pull requests (main requires a PR, Vercel and GitGuardian checks, resolved review threads; 0 approvals).
- Edit the Zapier Zap `send_email_final` in Douglas's signed-in Chrome.
- Change no SignalWire account or number settings, account security or billing without asking.

## Decisions (dated)
- 2026-12-02: PDF is rendered in Node (pdf-lib) by a port of `generate_v2.py` over the kit's `build_layout.py`, because Vercel functions have no LibreOffice; the kit's examples are the regression reference.
- 2026-12-02: Faces are those the approved v2 PDFs embed (Liberation Sans, Linux Libertine G), bundled under `lib/stationery/fonts` with licences in `lib/stationery/README.md`.
- 2026-12-02: Email transport stays the Zapier hook; the payload gains `html`, `attachment_url`, `attachment_name`, and the Zap maps them after deploy.
- 2026-12-02: Prose-only drafts are no longer printed on the plain Courier review copy; every draft is the branded page marked "Draft for review".

## Facts (with provenance)
- Repo CaptainPhantasy/LAILIVE deploys to Vercel project `legacy_site` (team legacy-floydslabs) from main. Probed via Vercel API 2026-12-02.
- Email Zap: `send_email_final` (Zap 332359195): Catch Hook, Run Python, Gmail Send Email from douglastalley1977@gmail.com, body type Plain, no attachment, Reply To unmapped. Probed in Zapier editor 2026-12-02.
- Owner notification addresses: douglastalley1977@gmail.com and douglas@legacyai.space (`lib/frontdesk.js` OWNER_ADDRESSES; a Nov 28 draft email in Gmail went to douglas@legacyai.space). Probed 2026-12-02.
- `@signalwire/sdk` latest is 3.18.0 (npm, modified 2026-12-02T06:29Z); LAILIVE pins 3.6.0 and uses it only in `lib/receptionist-concierge.js` and `lib/missed-call-live.js`. The owner PIN path returns inline SWML with one tool. Probed 2026-12-02.

## Evidence pointers
- docs/evidence/EVIDENCE.md; PR https://github.com/CaptainPhantasy/LAILIVE/pull/30.

## Remaining work
- Merge PR 30; confirm the production deployment is READY (R10).
- Map `html` and the attachment in the Zap; set body type HTML (R11).
- Live acceptance sends and inspection (R12).
- SignalWire SDK upgrade (R14).

## Blockers
- None at 2026-12-02 04:00 EST.

## Next action
- Resolve the three automated review threads on PR 30, merge, then switch the Zap.

## What could not be verified
- A live phone dictation using the new tool fields (needs Douglas to call; the agent places no calls).
- Font rendering in every mail client (checked Gmail only once live).
