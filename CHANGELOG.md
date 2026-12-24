# Changelog

Easy Street (the platform behind LAILIVE and Darla). Every edit raises the version in
`package.json` and adds an entry here; pull requests fail without both. Versions follow
`MAJOR.MINOR.PATCH`: patch for fixes, minor for new behaviour, major for a change that
breaks how a client or Darla works. Each release to production is tagged `vX.Y.Z`.

To see what is running: `/api/version` on any deployment, the Platform health panel in
the console, the last line of every call report, and the `version` field on Darla's
email and AI usage log lines.

## 1.9.0 - 2026-12-24

- Company details fills itself in from the company's own website. The owner types the address
  and presses Fill it in. Name, phone, email, address, hours, logo, three colors, what the
  company stands for, how it talks and who runs it are read and saved, with no approval step.
- What the site does not say stays blank and is listed. What the owner typed is never replaced.
  Words are kept only when they stand on the site exactly as written.
- It opens public web addresses only, checked again at every redirect, with size and time
  limits. Page text is never followed as an instruction. An owner's email is never taken
  from a website, because it decides whose emails the receptionist obeys.

## 1.8.0 - 2026-12-24
A client company's own copy now speaks as that company everywhere. Legacy AI's documents and
emails are unchanged.
- Three colors for each company: main, second and third. Headings and rules use the main one,
  the button a customer presses uses the second, links use the third. An empty second or third
  color follows the main one, so a company saved with one color looks as it did. A color too
  light to read is darkened just enough wherever it carries words.
- The company's own logo, added on `/company/` from any picture and kept in that company's own
  database. It is on quotes, invoices, letters, signed copies, photo quotes and every email.
- `/company/` also holds what customers see: company phone, email and address, who signs and
  their role, and in the company's own words what it stands for and how it talks. Drafts of
  posts and review replies follow those words. A console save leaves these fields alone.
- Mail from a client's copy carries the company's name over the address set for it
  (`RESEND_FROM`). With no address set nothing is sent; it never falls back to Legacy AI's.
  Notices carry no reply address until the company has its own (`FRONTDESK_REPLY_DOMAIN`).
- The workspace menu now links to Company details; before, only someone who knew its address
  could open it.
- Practice mode: with `TEST_MAIL_TO` set, every email goes to that one address and its subject
  says who it was for. The workspace says practice mode is on.
- A client's owner cannot open the platform console (`/admin`) unless
  `PLATFORM_ADMIN_SUBJECTS` says so.
- Easy Street on a client's copy is its own application and never part of that client's
  website. Its address opens the sign-in. It publishes the workspace, company details and the
  pages a customer reaches from a link Easy Street sent, and nothing else. The website chat,
  blog, public demonstrations and FlipSpeak answer 404 there. A blog post written from a voice
  memo is for the owner to copy onto their own site. Book Online takes no payment, so it is
  closed on a client's copy until `CUSTOMER_BOOKING=on`. The texting terms page is open.
- Book Online says when texts have not started yet.
- A client with no business number set sees that, not Legacy AI's number, and replies to its
  monthly report never go to Legacy AI.
- New test: a client company used from its first day (sign in, company, quote, signature,
  invoice, payment, every scheduled job), reading every page and email for another company's name.
- A client's build stops, and publishes nothing, if it would hold any other page, a link to one,
  or Legacy AI's name, and when a setting it cannot run without is missing. `TENANT_SLUG` is the
  one setting that decides it. Legacy AI's own deployment publishes what it did before.
- One merge builds every company's copy, so the test suite runs once, on Legacy AI's own
  production build. A client's production build only builds.

## 1.7.0 - 2026-12-24
The platform console gets its own install, separate from every client's. This release adds
it; `/admin` on a client's install keeps working until the release after it.
- `console/` is a separate application in this repository: own hosting project, own address,
  own database, no scheduled jobs. `build-vercel.mjs` puts none of it in a client's build.
  - Sign-in is by passkey: Face ID, Touch ID or a FIDO2 security key such as a YubiKey. There
    is no password. One passkey finishes the set-up; more can be added or removed later.
    Eight one-time recovery codes are the way back in. Sessions last 12 hours, are kept on
    the server and can all be ended at once.
  - It keeps the client list (including a waiting list), plans, setup steps and FlipSpeak
    crew codes. It keeps no customer of any client and no key to any client.
- The administrator's door on each install: opening a client asks for the passkey again, then
  asks that client's install for a pass with a short-lived identity token made out to that one
  client. The install writes the visit down before it answers. A pass works once, within a
  minute. The visit lasts an hour at most, and the administrator cannot change the owner's
  password or phone PIN. The door is closed until an install sets `CONSOLE_PROJECT_ID` and
  `CONSOLE_ISSUER`.
- `/company/`, for the owner on their own install: company, contacts, receptionist wording,
  the monthly report, and every administrator visit with a button that ends an open one.
  Once the owner's contacts are saved, only the owner can change them.
- Links to documents handed out during an administrator's visit stop working when it ends,
  the one that opens a draft written during the visit included. The owner's mailed link stays.
- The older token sign-in works only where an install sets `NEON_AUTH_BASE_URL`; before, it fell
  back to a fixed address.
- `npm run proving-ground:console` runs the console and two made-up client installs side by
  side, in memory.
- GitHub's test run may take 30 minutes instead of 15. The same tests take it anywhere from 9
  to 15 minutes, and a run where all 1,161 passed was stopped at the old limit.

## 1.6.0 - 2026-12-24
The owner workspace (`/owner/`) is a set of screens instead of one long page. Nothing a
customer receives changes, and nothing new can be sent from it.
- Today opens first: today's visits in time order, the three things to do first, everything
  else that can wait, tomorrow, the money, and what goes out by itself.
- Each kind of record has its own screen with its own list and tabs (Open, Paid, For later,
  Finished, Trash): Inquiries, Calls and reviews, Jobs, Quotes, Invoices, Documents and
  Website visitors. The assistant, competitor research, payments, updates and phone line,
  and the PIN each have a screen too. A quote is in one place from draft to yes, with the job
  and invoices it became.
- A record opens on its own page (phone), over the list (tablet) or beside it (computer),
  with the customer's phone, email and address, every action the old page had, and
  everything else kept about the same person, matched by email or phone only.
- Search finds any record by name, phone number typed any way, quote, invoice or job number,
  address or private note, finished and Trash items included. Press / on a keyboard.
- The menu is the owner's: order, the phone's bottom bar and hidden screens, changed with
  buttons or in plain words, kept on the server so every device shows the same.
- Mark as, snooze and menu changes can be undone from the message that confirms them.
- The same for every company: the workspace shows that company's own name and receptionist from
  its record (`/api/owner/status` sends them), and a new workspace with no records says where
  to begin. The Darla PIN screen is now called Phone PIN.
- Three layouts (phone, tablet, computer). Old addresses such as `/owner/#s-quote-work`,
  used in emails already sent, open the right screen.
- Server, for the owner only: jobs carry the customer's phone, email and address; bookings
  carry who booked and why; documents carry the client's name; accepted quotes report what
  was paid this week; `/api/owner/new-document?kind=` opens the form on that kind;
  `/api/owner/preferences` keeps the menu.
- Darla's check of her own mailbox runs twice an hour (:11 and :41) instead of every ten
  minutes. New mail still reaches her at once through the mail provider's notice; this check
  only picks up a message whose first read failed, so such a message now waits up to 30
  minutes instead of 10. Each check wakes the database for about five minutes, so a check
  every ten minutes kept it running most of the day for nothing (pull request 107, first
  numbered 1.3.10).

## 1.5.0 - 2026-12-24
Customer texting, ready and switched off. Every company's install works the same way, from
its own settings, through its own SignalWire project; nothing goes through Zapier. Nothing
is sent, or saved up to send, until two switches are both set to `true`:
`TEXTING_REGISTRATION_APPROVED` (that company's registration is approved) and
`FRONTDESK_CUSTOMER_SMS_ENABLED` (the owner says texts may go out).
- Book Online has a box beside the phone number to agree to texts. It starts empty and
  booking never needs it. The exact words, the number and the time are kept. It shows once
  the install has its own texting number (`FRONTDESK_SMS_FROM`), because the carriers look
  at it before they approve a registration.
- New page `/texting-terms/` in the company's own name: what is sent, how to agree, how to
  stop, and how the number is kept private. Legacy AI's privacy policy says the same.
- STOP counts the moment it arrives, also when written as "please stop texting me", and is
  checked again just before every text. START brings back only an agreement made before.
  Once switched on, STOP, START and HELP are answered in the company's own name and phone.
- Texts that go out once switched on, only to people who agreed: a confirmation when they
  book online, and "on the way" when a job is marked en route (the job page says whether it
  went, and why not).
- The owner picks the hours texts go out (`/api/owner/texting-hours`); they start at 9 AM to
  8 PM Indiana time. A confirmation asked for outside them waits for the first hour, and an
  "on the way" text is not sent late. The hourly run that sends the waiting ones shares the
  mailbox check's minute, and never touches the database while texting is off.
- The same text is never sent twice, one person gets at most 6 a day and an install at most
  200. SignalWire's report on each text is kept, with its reason code when one is refused.
- A text with only pictures is no longer turned away: it is kept and the owner is told, with
  links to the pictures.
- The automatic reply to a customer's text names that company, not Legacy AI.
- Owner texts about calls go to the mobile number on the company's own record, not to a
  number written in the code, and a refusal by SignalWire is logged with its reason code
  even when a fallback delivers the text.

## 1.3.9 - 2026-12-24
- Owner calls: a dictated document saves on the first try when the phone tool sends empty
  details. On the live line (12:54 AM Dec 24) Darla sent `until: ""` with an invoice and the
  server refused it three times ("Use a date like 2026-12-31") before she saved without the
  details. Empty strings, lists and groups now mean "not said" on the phone path, as they
  already did on the workspace form (one shared `dropBlankFields`). A real date in the wrong
  form is still refused with its reason. Follows 1.3.8 (pull request 103).

## 1.3.8 - 2026-12-24
- Follow-ups: a planned follow-up email about a quote is checked against that quote on
  the day it is due. It is not sent, and is kept with the reason, when the customer has
  accepted or signed the quote, wrote back after the plan was made, or the quote is marked
  declined, was replaced by a newer quote, was discarded, archived or moved to Trash. The
  owner gets one email saying which email was held and why, with the link to send it
  anyway, and the workspace's Activity list shows it as "not sent, because ...". Before,
  an approved follow-up still went out after the customer had said yes.
- A follow-up planned on the customer's earlier inquiry (website, call or email) counts
  as being about the first quote sent to them after that inquiry. A plan on an inquiry
  that came in after every quote is about something else and sends as before.
- Only this quote's own acceptance counts: a revised quote waits for its own yes, and an
  acceptance the owner undid no longer holds anything. A customer reply holds the email
  unless the intake tied it to some other document, such as another job's invoice.
- If that check cannot be made (the database does not answer), the email is not sent on
  a guess: the step goes back to approved and is tried on the next run.
- A held follow-up can be reopened as a draft, from Activity or from its follow-up page.
  Once the owner approves it again it goes out, unless the customer answers again after
  that approval.

## 1.3.7 - 2026-12-23
Fixes from the live $100 test quote run on 1.3.6 (Stripe test mode, Dec 23).
- Pay links: no invoice that is no longer owed keeps a link a customer can pay.
  - Voiding or writing off an invoice says that its pay link was switched off.
  - A sent invoice that is still owed can no longer be archived or moved to Trash from
    Documents; it is first paid, voided or written off under Invoices, which closes its link.
  - Removing the Stripe key now also closes links left open on paid or void invoices.
  - The daily invoice check switches off any link still open on a paid, void or written-off
    invoice (Stripe unreachable when it closed, for example) and emails the owner the
    invoices whose links Stripe would not close, with how to close them in Stripe.
- Payments Stripe takes that LAILIVE does not apply are never dropped or marked paid by
  themselves: a payment on a voided or written-off invoice, on an invoice already paid
  (paid twice), through an older pay link, or for a different amount. The owner gets one
  email per payment saying what came in and what to do (refund, or reopen and record it);
  the customer gets no thank-you. If that email cannot go out, Stripe is asked to send the
  payment notice again, so it is not lost. The notice is kept as pending until the email
  is accepted, so a run that stops part way is told on Stripe's next delivery, and two
  deliveries at once never tell the owner twice (automated review on PR 102).
- The daily sweep of pay links stops at a 20-second budget and tries the links that failed
  longest ago first, so a stalled Stripe can never stop the daily due notices that run after
  it (automated review on PR 102).
- Review page:
  - Approving a quote straight from the page as it loaded no longer fails with "Save your
    reviewed document details before approving." The pricing and billing boxes show a
    choice the draft had not set, and that counted as an edit.
  - A refusal from the page now shows as a short page with the reason and a way back,
    not as raw data.
  - A sent or discarded document's page no longer shows Save changes or Approve; it says
    when it was sent and that it can no longer be changed there.
  - The stale note "Invoices are manual drafts; no Stripe invoice or payment is created." is
    replaced: when payments are on, the invoice email and PDF carry a card pay link.
- Accepted quotes: a voided or written-off invoice reads "closed (void or written off),
  nothing owed" instead of "sent".
- Hold messages name the deposit request by its amount or number instead of repeating its
  title ("The deposit request Deposit for Quote...").

## 1.3.6 - 2026-12-23
- Quote to work: a deposit request that is still a draft now holds the final invoice, the
  same way an open one does, and a deposit request can no longer be sent after the final
  invoice went out. Before, sending the final invoice first let both ask for the same money
  (automated review on PR 98).

## 1.3.5 - 2026-12-23
- Quote to work, six fixes from the automated review on PR 98 (all in code live since 1.3.0):
  - A deposit larger than the last invoice no longer overcharges. It comes off the last
    invoice first and spills onto an earlier one only when the later ones cannot hold it
    (a $1,000 job in two $500 visits with a $750 deposit now asks $250, then $0).
  - Money paid on a deposit before its balance was voided still comes off the final invoice.
  - An acceptance whose drafting failed part way (for example a preview that could not be
    made) is finished by the next accept, from where it stopped, with nothing drafted twice.
  - A credit offered after a lowered price can be given on an invoice that was already
    paid; it is recorded as money owed back, never more than was paid on it.
  - Once a newer revision is accepted, an older revision's sign-off link refuses to sign
    or accept, so it can no longer roll the job and invoices back to an older price.
  - Extra work added while an invoice is being sent goes on its own draft invoice instead of
    being marked billed on an invoice that went out without it.
- Four more fixes from the review of those fixes (PR 101):
  - An updated price for a quote that was only waiting to be honoured is drafted as a first
    acceptance, with its deposit, instead of being treated as a revision.
  - When two people add extra work at once, a shared draft invoice is never thrown away
    while an extra is billed on it, and each draft lists only its own extras.
  - A credit given after an invoice was paid is its own entry in the books, so income reads
    the same whichever order the books were brought in.
  - The deposit share on an invoice is kept apart from a payment the owner entered on it,
    so neither is overwritten or counted twice.

## 1.3.4 - 2026-12-23
- The platform console lists Legacy AI itself. Its own deployment runs on built-in details
  until a record is saved, so it was missing from the Companies list, and its Payments
  stop could not open there (Douglas, 2026-12-23). It is now listed as "This deployment",
  marked as running on its built-in details, with its Payments panel; Save as its record
  keeps those details as its record (nothing is written until then) and opens FlipSpeak
  for it. A client's deployment with no record never shows Legacy AI's details.
- With a Stripe test key switched on, customer invoices no longer carry a test-mode pay
  link that no real card can pay. In test mode only an invoice addressed to the owner's own
  addresses gets a link (for an end-to-end check); a customer's goes out without one, as with
  payments off. The Payments panel says so in test mode.
- The Stripe key box in Payments asks browsers and password managers not to fill a saved
  sign-in password into it. Chrome had been offering the owner password there.

## 1.3.3 - 2026-12-22
- Darla's receptionist line accepts the webhook password the way SignalWire sends it. On the
  first live test call (2026-12-22) SignalWire put the URL's percent-encoded password (`%25`,
  `%3F`) into the Basic header unchanged, so the right user name failed with
  `password_mismatch` and the caller heard a carrier "unavailable" message. She now accepts
  the literal secret or text that decodes to exactly it, as the front desk already does
  (`lib/frontdesk.js`). Tests cover the encoded form, a wrong encoded password, a malformed
  encoding, a wrong user name and her tool calls.

## 1.3.2 - 2026-12-21
- Google Search pack for legacyai.space (record and owner steps in
  `docs/google-search-pack-2026-12-21.md`; look again on 2027-01-18):
  - Each tracked search has a page that targets it: the home page for "AI automation agency
    Indiana" (title, description, one first-screen sentence), The Deal for "small business
    automation" and the missed-call page for "missed call text back service" (title,
    description, opening sentence and `Service` structured data). llms.txt and
    llms-full.txt follow.
  - The home title (64 characters, brand first) and the home and privacy descriptions (156
    and 161) now fit.
  - The sitemap no longer lists noindexed pages: the customer notes page while no note is
    approved, and the areas index, now noindex until an area page exists. Area pages carry
    breadcrumbs.
  - The booking, missed-call, receptionist and voice-report footers link to the intake.
  - Tests: each tracked search has its page; titles, descriptions, one H1, the intake link and
    the phone number on every public page; no noindexed page in the sitemap; no rating or
    review markup about the business.

## 1.3.1 - 2026-12-20
- Darla's code-built agent now does what the live dashboard script does: every receptionist call is
  recorded with a beep (up to the 20-minute call limit), and an existing client with an outage, an urgent
  deliverable or a website down can be put through to the owner's mobile, coming back to Darla for an
  urgent message if he doesn't pick up.
- The rest of the live script's instructions, read in the SignalWire dashboard on 2026-12-20, now
  reach the code-built Darla too: she never hangs up on a caller (except at the call limit), uses the
  legal name Legacy AI LLC, asks for a business name and only asks for a street address when a site
  visit is involved, never issues invoices, charges or promises warranties, takes private owner
  requests as a message, and gets an urgent caller's details before offering the transfer.
- SignalWire SDK 3.18.0 to 3.18.2 (chat-gateway fixes only).
- A prompt section added after the receptionist text now lands in the prompt; the POM call it used was
  dropped by the raw prompt text.

## 1.3.0 - 2026-12-20

- From an accepted quote to the job and the invoice (Douglas, Dec 20: "Build it", on the
  14-point design). Built on 1.2.0's workspace choices.
  - **Two ways to accept.** The customer accepts on the quote's sign-off link, picking the
    option and ticking the extras they want there; or the owner accepts for them under
    Documents ("Accept for the customer…"), by phone or by email to Darla ("Pat accepted
    Q-012, option B with the cleanout"). Each records who, when, which version and what
    was chosen.
  - **Options and optional extras on quotes.** A quote line can be one of several options
    or an optional extra, and can name a stage. The PDF prices the included lines and the
    first option and lists the rest under "Your choices". Only what was accepted carries
    forward.
  - **Accepted once.** Pressing again, or the customer and the owner both accepting,
    returns the same acceptance and the same drafts.
  - **Drafts, not sends.** Accepting drafts a job for each visit (off the dispatch board
    until the owner schedules it), the invoices and, when the owner takes deposits, a
    deposit request. The owner gets one email, and the new Accepted quotes part of the
    workspace has Schedule job, Review or edit, Send, Discard and Record a payment.
  - **Deposits and part payments.** The final invoice waits while a deposit is still open,
    then takes off what was paid on it and shows it. Part payments are recorded with how
    they were paid; reminders, the owner's lists and a new online pay link ask for what is
    still owed. Stripe payments are recorded the same way.
  - **Changes after acceptance.** "Change the price" drafts a revision of the quote for the
    owner to edit and send. Once the customer accepts it, draft invoices follow it; an
    invoice already sent is never edited, and the difference is drafted as a new invoice,
    or offered as a credit when the price went down.
  - **Fixed price or time and materials**, set on each quote. The technician can add extra
    work found on site from the job page; on a fixed price it waits for the owner's
    approval before it is billed.
  - Found by walking it end to end as owner, customer and technician on test data, and
    fixed: refreshing the job page after adding extra work no longer adds it twice; the
    invoice email shows what was already paid above the amount due, as the PDF does; the
    customer's sign-off page names each option and optional extra in its line list.
  - Review fixes: "do not send my invoices..." and "don't take a 50% deposit" now turn
    those off; the deposit check and deduction run for every way an invoice is sent,
    the review page's Approve included; a quote's tax carries into its acceptance and
    invoices; later revisions bill or credit only what is still different and keep
    extra work already on a draft; an updated price replaces an expired acceptance
    still waiting to be honoured; two payments at once cannot overpay an invoice; and
    the Books ledger counts money received, not credits given; the signed copy of a quote says which
    option and extras the customer chose and the total they accepted.
  - **More than one visit**, billed per visit, per stage or once at the end.
  - **The owner's billing sentence**, shown in the workspace and changed in his own words
    ("Take a 25% deposit", "Send my invoices when a job is done", "Don't send anything
    automatically"). It starts at: bill when the job is done, no deposit, nothing sent by
    itself.
  - **Undo.** Reopen discards drafts nobody touched, asks before cancelling a scheduled
    job, and keeps and names an invoice already sent.
  - **Expired quotes.** A quote accepted after its valid-through date waits for the owner
    to honour the old price or send an updated one; the customer is told the price will be
    confirmed.
  - **Reports.** The daily update and the monthly report give quotes sent and accepted,
    and money booked, invoiced and paid.
- A sent quote is no longer marked "Accepted" as a plain workspace mark: accepting drafts
  its work. A job drafted from a quote offers "Discard this draft job" until scheduled.

## 1.2.0 - 2026-12-20

- The Private workspace gives every item the actions a person expects, not one button
  (Douglas, Dec 20: "add the ability to mark tasks cancelled and add other human expected
  responses ... Users should be able to apply all common choices as expected"). Each open
  item keeps its own buttons and gains two more:
  - **Mark as…**, the outcomes that fit what it is and where it stands:
    - Inquiries: Done, Won (became work), Lost, Not a fit, Cancelled by the customer,
      Not a lead (test or spam), Move to Trash.
    - Quotes you sent: Accepted, Declined, Expired, Withdrawn, Done, Move to Trash.
    - Documents: a draft can be cancelled (it can then no longer be approved or sent);
      a sent document can be archived, and a sent quote marked Accepted or Declined.
    - Invoices: an open invoice can be voided or written off, which first closes its
      Stripe pay link (if Stripe cannot be reached nothing changes, and the owner is
      told); a paid or void invoice can be archived. Mark paid, Void and Write off each
      take a second press to confirm.
    - Jobs: Mark completed, Cancel this job or Customer no-show while open; Archive once
      done. Open jobs also link to the dispatch board to reschedule or reassign.
    - Activity: calls and messages (Handled, Spam), bookings (Customer no-show, Hide) and
      reviews (Resolved, Hide) take the owner's own outcome; none of these contacts anyone
      or changes the booking or review. Follow-up emails: Stop this email before it
      sends; Reopen as a draft.
  - **More**: Pin to top, Snooze until tomorrow, next Monday, for a month or a day you
    pick (8:00 AM Indiana time), and a private note only the owner sees.
- Nothing is deleted. Each section folds its items into Snoozed (Wake now), Closed
  (Reopen) and Trash (Restore), each saying what was decided and when. The counts and
  the loaded line count open items only.
- Each outcome moves the item's own record where that changes what can still happen:
  closing an inquiry or quote stops its unsent follow-up emails (and says how many); a
  cancelled job shows as cancelled on the technician page, with no next step or photo
  buttons, and the dispatcher no longer counts it against a technician's time. Reopen
  moves each one back, and says what it cannot undo (stopped emails stay stopped; a void
  invoice's old pay link stays closed). A cancelled job reopened after its technician was
  given that time comes back without a technician, with a line naming the job that took
  the slot, so nobody is booked twice. The same check runs when a completed job is
  reopened, and the dispatch board shows such a job as needing someone. An older dispatch
  confirmation link cannot assign anyone to a job the owner has cancelled.
- A voided, written-off or archived invoice stays listed under Closed however many newer
  invoices have closed since, so it can always be reopened.
- The choices reach past the workspace where they should:
  - An inquiry marked Not a lead (test or spam) is left out of the lead counts in the
    monthly client report and the lead-source lines, and out of the daily update.
  - A call marked Spam is left out of the daily update. The update says how many it left
    out and why.
  - A review request marked Resolved, hidden or trashed gets no seven-day reminder nudge.
  - Already in place and now driven by the choices: a closed inquiry or quote sends no
    more follow-up emails; a cancelled draft drops out of the daily update's waiting
    drafts and can no longer be approved; a void or written-off invoice leaves the open
    invoice count and gets no payment reminders.
- Trash keeps the outcome of anything closed before it went there: Restore puts it back
  under Closed with that outcome (a completed job stays completed, a void invoice stays
  void), and Reopen there undoes it.
- Your phone line: a read-only look at the live SignalWire line from the workspace (what
  answers the business number, the agents and scripts on the project, the latest 20
  calls), read through the server's own SignalWire token so no SignalWire login is
  needed. "Email it to me" sends the same report to the owner's own address. Passwords
  and tokens in any URL or field are hidden. Nothing on SignalWire is changed.
- Find an item: one box searches every list by name, company, words or note, including
  the Snoozed, Closed and Trash folds (each folded item shows its note, so a note search
  finds it there too).
- Sign out is a quieter button, so it is not mistaken for an everyday action.
- Every action is recorded in `legacy_owner_mark_events`. Closing still works where
  follow-up emails, job events or dispatch were never set up: those tables are looked up
  before they are used, instead of a failed query aborting the whole save.
- Fix: the "Platform console" link in the workspace header now shows right after sign-in
  (it was checked only on page load, before sign-in, so it needed a reload).
- Fix: the PIN page without its setup link was a dead end ("Open your private setup link
  to continue", no link). It now says what the link is and links to the PIN section of
  the workspace, has a way back, and uses the workspace's look.
- Test fix: the emailed payment-reminder test read its 14-day link by the real clock while
  the link was signed on the test's fixed day, so it failed from Dec 17 on with no code change.

## 1.1.0 - 2026-12-17

- New public page `/privacy/`: the privacy policy for legacyai.space, the 812-412-3454
  phone and text line, and client services. It describes what the code actually collects
  (inquiries, detail saving with its stop control and Global Privacy Control, first-touch
  ad source, call transcripts and summaries, texts with STOP and START, voice-report notes,
  Stripe payments), what stays in the browser, the providers involved, and how to ask for
  a copy, a correction or deletion. Effective December 17, 2026.
- Every public page footer links to the privacy policy. The page is in the sitemap and
  the SEO checks. Its layout differs by device: a contents rail on desktop, a two-column
  contents list on tablet, and a folding contents list on phones.

## 1.0.1 - 2026-12-14

- The Board, the concierge and the owner status default now pin DeepSeek V4.1 Flash 1214
  (`deepseek/deepseek-v4.1-flash-1214` on the AI Gateway), DeepSeek's December 14 Flash
  checkpoint, in place of the 1017 checkpoint.

## 1.0.0 - 2026-12-11

- Versioning starts. One version source (`package.json`), shown at `/api/version`, in the
  console's health panel, on every call report and on Darla's email and AI usage logs.
- The code-built receptionist and owner mode carry the version in their call data.
- Includes everything merged through PR 89: quiet idle mail checks, retries that reuse
  the first reading, finished text sent as a branded letter in full, and previews that
  build only on request.
