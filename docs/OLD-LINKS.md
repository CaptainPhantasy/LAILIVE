# Links that are already out there

Written 4:22 PM on December 24 2026; in the code since 2.0.1.

**The rule.** A customer never sees Easy Street and never reaches it, not even behind the website. Douglas Talley,
December 24 2026: "their clients are never going to lay eyes or interact with Easy Street directly."

## How many are out there

Read from the live records on December 24 2026 at 4:22 PM, counts only:

| Link a customer could hold | Works for | Ever sent to a customer | Still open, sent to his own or test addresses |
|---|---|---|---|
| Sign-off page of a quote, invoice, letter or report | 30 days | 0 | 14, the last until January 22 2027 |
| PDF of the same | 7 days | 0 | 3, the last until December 30 2026 |
| PDF of a photo quote | 60 days | 0 | 0 |
| Review request | 30 days | 0 | 0 |

All 17 documents, 4 review requests and 1 photo quote that were ever emailed went to his own addresses or test addresses.
Pay links open at the card company, not here, and no invoice is open. A link that he copied and sent by hand would not
show in these records.

## What happens to each address

| Who holds it | Address | What happens |
|---|---|---|
| A customer | `/api/frontdesk/document`, `signoff`, `review`, `quote-photo` | the website shows its own plain page: "This link has ended. Reply to the email it came in, or call 812-412-3454, and we'll send it to you again." It asks nobody and passes nothing on. A form sent from an old page gets the same answer |
| Douglas | `/owner`, `/admin`, and the approval links in emails to himself (`content`, `blog-post`, `jobs` and the like) | his browser goes to the new address |
| Douglas | the four customer addresses above, in his own draft emails | the plain page too, since the address does not say who holds it. He opens the draft in his workspace instead. A form sent from an old page of his says that nothing was saved. These links last 7 days at most, 14 for a photo quote |
| Phone line, card company, mail service | their own addresses | each company's own setting is changed to the new address at the switch. Until the last one is changed, the website carries those calls over whole. They are listed one by one, and no customer page is among them |
| Anyone | every website page | answered here, as before |

Keeping PDFs on the website was considered and is not needed: no customer has a link to one.

New quotes and invoices go out as the company's own email with the PDF attached, with no link to any of these addresses.

## How it is kept that way

`lib/moved-links.js` names the addresses that may go anywhere else: his own links, and the calls of the services.
Everything not named gets the plain page. `scripts/website-only.mjs` runs first in the tests and in every build. It
tries each customer address as a visit and as a sent form, and stops the build if any of them is passed on. It also
stops if any other file uses the office's address, names a website that is not on its list, or sends a form away.

What it cannot see: a setting on the hosting itself, or an address put together from pieces in the code on purpose.

One thing to watch at the switch. The old system also let a service create a review request or a photo quote by posting
to `review` and `quote-photo`. No such caller was found in the code. If one is set up at the phone company, it gets a
plain refusal here, and it must be given the new address directly.
