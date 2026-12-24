# What the website keeps, sends and calls

Written December 24 2026 from the code. Nothing here holds a key or a password.

| What | Address | Where it is kept or done |
|---|---|---|
| Inquiry forms (Intake, "Compare & plan", the Board's contact step, tool pages) | `/api/inquiries` | tables `legacy_contacts`, `legacy_inquiries`, `legacy_inquiry_interests`, `legacy_consent_events`, `legacy_submission_receipts` |
| Details typed into a form that is not sent | `/api/visitor` | `legacy_visitor_contacts`, `legacy_contact_evidence` |
| Where a visitor came from | with the two above | `legacy_lead_sources` |
| Service list and permission wording | `/api/concierge/catalog` | `dist/service-catalog.json` |
| Service helper chat | `/api/concierge` | AI Gateway; `legacy_rate_limits` |
| Website chat: questions, visits, messages | `/api/closer` | `lib/site-facts.js`, the calendar, mail to the owner |
| Book Online | `/api/book` | the calendar; `legacy_live_bookings`, `legacy_book_requests`, `legacy_closer_messages` |
| Texting agreement on Book Online | `/api/book`, `/texting-terms/` | `legacy_text_consent`; the website sends no texts |
| The Board | `/api/board` | AI Gateway; `legacy_board_sessions` |
| Voice report and its PDF | `/api/voice-report`, `/api/voice-report-pdf` | made and handed over; not kept |
| Missed-call demo line | `/api/missed-call` | `legacy_missed_call_demo`; switched off |
| Blog | `/blog/`, `/blog/<name>`, its sitemap and feed | `legacy_blog_posts`, read only; none published on December 24 |
| Version | `/api/version` | `package.json` |

- The website emails the owner every inquiry, booking and chat message (`lib/site-mail.js`). It can write to nobody else.
- It sends no texts. It keeps who agreed to them, and in which words.
- It runs no timed jobs.
- An address it does not have gets the ordinary "page not found".
- Booking checks the calendar again just before it writes, so a time taken by hand in the meantime is never booked twice.
