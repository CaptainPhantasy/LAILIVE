# Changelog

Legacy AI's website, legacyai.space. Every edit raises the version in `package.json` and adds an entry
here; pull requests fail without both. Versions follow `MAJOR.MINOR.PATCH`. To see what is running, open
`/api/version`. A version number that is missing below changed nothing on the website.

## 2.1.0 - not released
This repository holds the website and nothing else.
- Every website page, picture, document and form stays, and the pages look the same.
- Everything that belongs to the website is on a list, `scripts/website-list.json`. The tests and the build
  stop for anything that is not on it.
- An address the website does not have gets the ordinary "page not found". Nothing is forwarded.
- The website keeps its own inquiries, bookings and texting agreements, and emails the owner each new inquiry.
- What the site says about the company comes from `lib/site-facts.js`. No timed jobs run here.
- Meet Darla keeps the phone number and nothing else. The hidden panel for calling from the browser is gone,
  and the chat's notes no longer mention it.
- The missed-call demo line has its own address, `/api/missed-call`. It is still switched off.
- Settings that belong to the website have its own names: `SITE_TEXT_NUMBER`, `SITE_TEXTING_ENABLED` and
  `SITE_MAIL_FROM`. Notices to the owner come from website@legacyai.space unless that last one says otherwise.
- `npm run practice` runs the whole site on made-up records that cannot reach anything live.

## 1.5.0 - 2026-12-24
- Book Online has a box beside the phone number to agree to texts. It starts empty and booking never needs it.
  The exact words, the number and the time are kept.
- New page `/texting-terms/`: what is sent, how to agree, how to stop, and how the number is kept private. The
  privacy policy says the same.

## 1.3.2 - 2026-12-21
- Google Search pack (record and owner steps in `docs/google-search-pack-2026-12-21.md`; look again on 2027-01-18):
  - Each tracked search has a page that targets it: the home page for "AI automation agency Indiana", The Deal
    for "small business automation" and the missed-call page for "missed call text back service".
  - The home title and the home and privacy descriptions now fit.
  - The sitemap no longer lists noindexed pages. Area pages carry breadcrumbs.
  - The booking, missed-call, receptionist and voice-report footers link to the intake.
  - Tests cover titles, descriptions, one H1, the intake link and the phone number on every public page.

## 1.1.0 - 2026-12-17
- New public page `/privacy/`: the privacy policy, linked from every public footer, with its own layout for
  phone, tablet and desktop.

## 1.0.1 - 2026-12-14
- The Board and the service helper use DeepSeek V4.1 Flash 1214.

## 1.0.0 - 2026-12-11
- Versioning starts, shown at `/api/version`.
