# Working in this repository

> **The rule for this repository.** This is Legacy AI's website, legacyai.space, and nothing else.
> Easy Street never goes in it: no page, address, library, timed job or record table of it, and no
> script or frame that loads it from somewhere else. Nothing of any client's goes in it either.
>
> Douglas Talley, December 24 2026: LAILIVE "is my website that has had the the parasite of Easy Street
> attached to it" and "it needs to be surgically removed from LAI live and given its own space." Then:
> "it needs to be ensured that it never happens again. I can't have a parasite trying to attach itself
> to a client site."
>
> `scripts/website-only.mjs` holds the rule. The tests and the build stop when it is broken. Do not
> loosen that check, and do not add to its lists, without Douglas's own word.

Before you change anything:

1. Run `node scripts/website-only.mjs`. It must say the repository holds nothing of Easy Street.
2. Read `README.md`, then `docs/WHAT-THE-WEBSITE-NEEDS.md` for what the website keeps, sends and calls.

While you work:

- Try every change on the practice copy (`npm run practice`). Never test on the live records, mail, phone, calendar or payments.
- Never put a key, a password or a customer's details in this repository. It is public.
- Every edit raises the version in `package.json` and adds an entry to `CHANGELOG.md`.
- `npm test` must pass. A test is never skipped or loosened to make it pass.
- Douglas merges to `main`. Nobody else does.
- A page or address that is meant to be new goes on the lists in `scripts/website-only.mjs`, in the same change, on Douglas's word.
