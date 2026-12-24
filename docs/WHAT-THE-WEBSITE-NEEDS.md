# What the website needs, and where each thing is answered

Written December 24 2026, from the code at 1.5.0 (commit fbf6145, live that day) and from reading the live
pages. "Office" means the separate system that Easy Street became. Nothing here holds a key or a password.

## Kept by the website itself

| What | Address | Where it is kept or done |
|---|---|---|
| Inquiry forms (Intake, "Compare & plan", the Board's contact step, tool pages) | `/api/inquiries` | tables `legacy_contacts`, `legacy_inquiries`, `legacy_inquiry_interests`, `legacy_consent_events`, `legacy_submission_receipts` |
| Details typed into a form that is not sent | `/api/visitor` | `legacy_visitor_contacts`, `legacy_contact_evidence` |
| Where a visitor came from | with the two above | `legacy_lead_sources` |
| Service list and permission wording | `/api/concierge/catalog` | `dist/service-catalog.json` |
| Service helper chat | `/api/concierge` | AI Gateway; `legacy_rate_limits` |
| Website chat: questions, visits, messages | `/api/closer` | `lib/site-facts.js`, the calendar, mail to the owner |
| Book Online | `/api/book` | the calendar; `legacy_live_bookings`, `legacy_book_requests`, `legacy_owner_notices` |
| Texting agreement on Book Online | `/api/book`, `/texting-terms/` | `legacy_text_consent`; the website sends no texts |
| The Board | `/api/board` | AI Gateway; `legacy_board_sessions` |
| Voice report and its PDF | `/api/voice-report`, `/api/voice-report-pdf` | made and handed over; not kept |
| Receptionist page demo | `/api/receptionist*` | answers "not enabled" on the live site before and after |
| Missed-call demo line | `/api/frontdesk/missed-call` | `legacy_missed_call_demo`; switched off today, as before |
| Blog | `/blog/`, `/blog/<name>`, its sitemap and feed | `legacy_blog_posts`, read only; none published on December 24 |
| Version | `/api/version` | `package.json` |

New: the website emails the owner every inquiry itself. Until 1.5.0 he was told by the office's noon and
6 PM update, which leaves with the office.

## Answered by the office after the split

Each of these calls an address on legacyai.space today. `lib/moved-links.js` carries the call to the office
unchanged until the caller's own setting is moved, so nothing is dropped in between.

| Who calls | Address today | What must be true before the switch |
|---|---|---|
| Phone line: the live receptionist, its tools and call reports | `/api/receptionist-agent`, `/api/receptionist-agent/*` | the office answers the same address on its own hosting, and accepts the same proof |
| Phone line: owner line, messages, calls, photos | `/api/frontdesk/owner`, `message`, `intake`, `tenants`, `competitors-watch`, `import-contacts` | same |
| Phone line: booking by voice | `/api/frontdesk/booking` | same; see "One calendar" |
| Text messages in, delivery reports | `/api/frontdesk/sms`, `texting`, `reply` | same. Delivery reports are signed over the web address they were sent to, so the office must check them against legacyai.space until the phone company has the new one |
| Card company | `/api/stripe/webhook` | the office holds the signing secret. A signed call is carried byte for byte, so it still checks |
| Mail service (mail to the receptionist) | `/api/frontdesk/intake` and the office's mail address | same |
| Voice agent's "tell the owner" tool | `/api/assistant/notify` | same |
| FlipSpeak app | `/api/flipspeak/access` | the console answers it (`CONSOLE_URL`) |
| 15 timed jobs (updates, reminders, monitoring, texting, intake) | `/api/owner/*`, `/api/frontdesk/intake`, `texting` | they run on the office's hosting and are off here, never both |

## Shared today, to be separated

1. **Records.** One database holds both today. The website's tables are the ones in the first list plus
   `legacy_rate_limits`. They stay where they are. The office's records move; none of the website's do.
2. **What the owner sees.** The office lists the website's inquiries, visitors, bookings and texting agreements
   by reading the same database. After the split it cannot. The website still emails each one to him, so none is
   missed, but the office needs a way to receive them. **Not made yet. Agree it before the switch.**
3. **One calendar.** Both sides book on the same calendar, and each checks it before it writes, so it is what
   prevents a double booking. Each side keeps its own list of bookings. A change to a website booking made in the
   office must be made on the calendar.
4. **STOP.** The website keeps who agreed to texts; the phone line knows who said STOP. Whoever sends a text must
   check both. Until that is joined, no text may be sent on the website's agreements. None is sent today.
5. **Blog.** Posts are written and approved in the office, and shown by the website. A way to hand over an approved
   post is **not made yet**. None is published today, so nothing is lost.
6. **Mail and keys.** The mail account, the calendar connection and the texting number's name are settings on the
   website's hosting. The office needs its own; the office's keys are removed from the website's hosting last.
7. **`TENANT_SLUG`.** If the live hosting has it, it must say `legacy-ai`, or the build stops.

## The live switch is safe only when

- the office runs on its own hosting with its own copy of its records, and answers every address in the second list;
- `lib/moved-links.js` shows customers the website's own plain page and passes none of them on (`docs/OLD-LINKS.md`);
- `OFFICE_URL` and `CONSOLE_URL` are set on the website's hosting, and one of his own links of each kind was opened;
- points 2 and 3 are agreed and points 1, 6 and 7 are checked;
- the way back in `docs/WAY-BACK.md` was read, and the last live deployment is still there to return to.
