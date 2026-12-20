# Evidence

One row per requirement (CLAUDE.md rule 57): `R | command or observation | output excerpt | host | date`.
A requirement with no row is open. Host `vm` is the cloud build container (probed with `hostname`), not mac-mini or inference.

| R | Command or observation | Output excerpt | Host | Date |
|---|---|---|---|---|
| R1 | Rendered `tenants/legacy-ai/tools/{quote,invoice,letter,brief}.json` with `lib/stationery`, rasterized with pdftoppm at 60 dpi, compared side by side with `tenants/legacy-ai/templates/Legacy-AI-{Quote,Invoice,Letter,Master}.pdf` | Same masthead, labels, ledger, totals and footer; positions within about 3 px at 60 dpi; same line breaks | vm | 2026-12-02 |
| R2 | `node --test test/stationery.test.js` | `# pass 12  # fail 0` (quote $950.00; invoice Amount due $700.00; 0.29 x $0.50 = $0.15) | vm | 2026-12-02 |
| R3 | `node --test test/stationery.test.js test/owner-documents.test.js` | `# pass 12`, `# pass 31` | vm | 2026-12-02 |
| R4 | `node --test test/owner-documents.test.js test/signoffs.test.js` | `# pass 31`, `# pass 5` | vm | 2026-12-02 |
| R5 | `node --test test/stationery.test.js test/frontdesk.test.js` | `# pass 12`, `# pass 34`; the text gateway gets plain text only | vm | 2026-12-02 |
| R7 | `node --test test/quote-photo.test.js` | `# pass 7` (subject `Quote Q-001 from Legacy AI: Replace the trap and dry the shelf`) | vm | 2026-12-02 |
| R8 | `node --test test/stationery.test.js` | `another company never inherits the Legacy AI page` passes | vm | 2026-12-02 |
| R9 | `npm test` | `# tests 462 # pass 462 # fail 0` before review fixes; per-file reruns green after | vm | 2026-12-02 |
| R20 | `node --test test/owner-marks.test.js`; local walk-through (scripted Chromium) of the real page and real owner handlers on test data at 393x852, 820x1180, 1440x900 | `# pass 17`; every choice shown and its result line, e.g. "Marked November support as Void. ... No payment reminders will go out for it."; screenshots in /mnt/project-files/lailive/owner-choices-proof/ | cloud container | 2026-12-20 |
| R21 | same walk-through | Closed (1) fold after a choice; Reopen, Wake now and Restore each returned the item; counts dropped from 3 to 2 inquiries while one was closed | cloud container | 2026-12-20 |
| R22 | `node --test test/owner-marks.test.js` | follow-up steps 'approved','draft' became 'cancelled', 'sent' kept; a 'sending' draft refused with 409; cancelled job page has no advance button and a POST advance returns 409 | cloud container | 2026-12-20 |
