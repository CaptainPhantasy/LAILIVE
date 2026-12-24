# Links that are already out there

Every address that was ever sent or saved keeps working. `lib/moved-links.js` does it; `vercel.json` sends the
old addresses to it.

| Who holds it | Address | What happens |
|---|---|---|
| Douglas's bookmarks | `/owner`, `/owner/...` | his browser goes to the same page at `OFFICE_URL` |
| Douglas's console | `/admin`, `/admin/...` | his browser goes to `CONSOLE_URL` |
| Customers | `/api/frontdesk/...` (quotes, documents, sign-off, invoices, pay, reviews, photos, booking changes) | the page opens at the same legacyai.space address. The website fetches it. The customer is never sent to, or shown, the office's address |
| Phone line, card company, mail service, voice agent | `/api/receptionist-agent`, `/api/frontdesk/...`, `/api/stripe/webhook`, `/api/assistant/notify` | the call is carried over whole, and the answer comes back whole |
| Anyone | `/book/`, `/texting-terms/`, `/blog/...` and every website page | answered here, as before |

The path and everything after the `?` are kept exactly, because a customer's link carries its own proof there.

- **Before the addresses are set**, a person sees "This page has moved" with the phone number, and a calling service
  gets an error, so it tries again. Nothing is answered with a false yes.
- **He signs in once more.** A sign-in belongs to one address, so the first visit at the new one asks for it again.
- **The office must** use legacyai.space in links and checks for documents that were sent before the switch, and
  accept a form sent from a legacyai.space page.
- **New customer links** should not use these addresses at all. This is for the ones already sent.

`test/moved-links.test.js` tries one of every kind.
