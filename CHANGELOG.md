# Changelog

Easy Street (the platform behind LAILIVE and Darla). Every edit raises the version in
`package.json` and adds an entry here; pull requests fail without both. Versions follow
`MAJOR.MINOR.PATCH`: patch for fixes, minor for new behaviour, major for a change that
breaks how a client or Darla works. Each release to production is tagged `vX.Y.Z`.

To see what is running: `/api/version` on any deployment, the Platform health panel in
the console, the last line of every call report, and the `version` field on Darla's
email and AI usage log lines.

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
