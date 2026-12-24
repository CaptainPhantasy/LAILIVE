# Working in this repository

> **The rule for this repository.** This is Legacy AI's website, legacyai.space, and nothing else.
> Everything that belongs to it is on the list in `scripts/website-list.json`. Anything that is not
> on that list stops the tests and the build: a page, an address, a library, a tool, a package, a
> record table, a setting, a timed job, or another website it would talk to.
>
> Douglas Talley set this on December 24 2026. Do not loosen the check in `scripts/website-only.mjs`,
> and do not add a line to the list, without his own word.

Before you change anything:

1. Run `node scripts/website-only.mjs`. It must say everything in the repository is on the website's list.
2. Read `README.md`, then `docs/WEBSITE.md` for what the website keeps, sends and calls.

While you work:

- Try every change on the practice copy (`npm run practice`). Never test on the live records, mail, phone, calendar or payments.
- Never put a key, a password or a customer's details in this repository. It is public.
- Every edit raises the version in `package.json` and adds an entry to `CHANGELOG.md`.
- `npm test` must pass. A test is never skipped or loosened to make it pass.
- Douglas merges to `main`. Nobody else does.
- Something new goes on the list in `scripts/website-list.json`, in the same change, on Douglas's word.
