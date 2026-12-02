# LAILIVE requirements: documents and email on the Legacy AI v2 templates

Owner: Douglas (Legacy AI). Recorded 2026-12-02. Format per CLAUDE.md rule 55:
`R<n> | requirement | how it is checked`. Assumptions sit beside the requirement they shape.
Owner overrides (rule 4): 2026-12-02, Douglas: ship live on main, not a preview ("I'd rather this be live so that we don't have to do it twice"); build order is data model, then templates, then the SignalWire SDK upgrade.

| R | Requirement | How it is checked |
|---|---|---|
| R1 | Every owner document kind (quote, invoice, letter, field report, Board memo) prints on the v2 Legacy AI stationery: masthead lockup, named styles, ruled ledger, totals, two-line footer. Assumption: the approved look is `tenants/legacy-ai/templates/*.pdf` (v2, rendered 2026-11-20). | Render the kit's four example JSONs through the live renderer and compare page images with the approved v2 PDFs; `test/stationery.test.js`. |
| R2 | Money on every document is exact: decimal arithmetic, each line rounded half up to cents, tax, payment received and credit applied exactly as the kit's `generate.py`. | `test/stationery.test.js` (kit totals $950.00 and $700.00 due, half-cent and fractional cases, overpayment). |
| R3 | Documents carry the kit's fields: customer name, company and address, subject, line detail and unit, tax, payment received, credit, how to pay, terms, next step, letter greeting and sign-off. Assumption: anything not stated is left out, never invented; tax defaults to $0.00 per the owner's standing phone instruction ("no service tax"). | Data model in `lib/stationery/owner-documents.js` (`documentFieldsSchema`); review page edits them; `test/stationery.test.js`, `test/owner-documents.test.js`. |
| R4 | The draft Douglas reviews, the copy the customer receives and the signed copy are the same page. | All three render through `renderOwnerDocument`; tests in `test/owner-documents.test.js`, `test/signoffs.test.js`. |
| R5 | Every email LAILIVE sends is a branded HTML page beside its plain body; email-to-text gateways stay plain. | `test/stationery.test.js` (mailer), `test/frontdesk.test.js`; live: inspect a delivered message's HTML. |
| R6 | Customer delivery emails attach the PDF and link to download and sign off. | `test/stationery.test.js`; live: Gmail message carries a PDF attachment. |
| R7 | Photo quotes go out as numbered kit quotes (Q-###) on the letterhead, never titled with the photo's file name; a quote the letterhead cannot print stays editable. | `test/quote-photo.test.js`. |
| R8 | The stationery is Legacy AI's only; another tenant keeps the generic renderer and plain email. | `test/stationery.test.js` (TENANT_SLUG=acme). |
| R9 | Existing behaviour and tests keep passing. | `npm test` (the Vercel build runs it). |
| R10 | Shipped live on main with a READY production deployment. | Vercel production deployment for the merge commit is READY. |
| R11 | The email Zap (send_email_final) sends the HTML page with the PDF attached, from douglastalley1977@gmail.com. | Zap configuration read back in Zapier; a live run's Gmail message is HTML with an attachment. |
| R12 | Live acceptance: one of each document type is sent through the real system with test data to douglas@floydslabs.com (customer copy) and the owner addresses (drafts); each delivered email and PDF is pulled back from Gmail and compared with the v2 sample for that type: same letterhead, fonts, colours, section order and spacing, every field filled with real data, no blanks, placeholders, "undefined", raw markup or plain-text fallback. | Gmail message IDs and Zap run IDs in EVIDENCE.md with the comparison. |
| R13 | The owner's phone tool can dictate every kind (including letters) and the kit fields. | `test/owner-documents.test.js` (schema). Live call test needs Douglas (no calls placed by the agent). |
| R14 | SignalWire SDK moves from 3.6.0 to 3.18.0 with the receptionist and owner PIN path still answering; the model is not gpt-5-mini or gpt-5-nano (retire 2026-12-11). | Separate change; tests plus a live call test by Douglas. Open. |
