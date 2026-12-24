# Making a preview he can open

A preview on `legacy_site` is handed the address of the live records. So a preview is made on hosting of its own that was
never given it: a separate Vercel project, not linked to any repository, with one setting, `SITE_PRACTICE=true`.

There the whole website runs on made-up records in memory. AI answers, calendar times and mail are made up. It has no key.
Records are forgotten when the server rests, and that is expected.

Second lock: every deployment that is not production is a practice copy too, whatever it was given (`lib/practice.js`),
and a build of legacyai.space with practice switched on stops.
