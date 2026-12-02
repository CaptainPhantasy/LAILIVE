# Legacy AI stationery (runtime)

The live renderer for Legacy AI's v2 document kit. Every owner document (quote,
invoice, letter, field report, Board memo), the photo quote and every signed
copy prints through here, and every email LAILIVE sends is wrapped in the
matching branded page.

| File | What it is |
|---|---|
| `contract.js` | The kit's JSON contract and arithmetic, ported from `tenants/legacy-ai/document-kit/Legacy-AI-Document-Kit/generate.py`. Keep the two in step. |
| `layout.js` | PDF port of the v2 layout (`tenants/legacy-ai/tools/generate_v2.py` over the kit's `build_layout.py`). |
| `owner-documents.js` | Maps a stored owner document onto the kit contract; the delivery email. |
| `email.js` | Branded HTML email in the stationery's system. |
| `fonts/` | The faces the approved v2 PDFs were rendered with. |
| `assets/legacy-ai-lockup.png` | The kit's lockup, unchanged. |

Checked against the approved PDFs in `tenants/legacy-ai/templates/` by rendering
the kit's own examples (`tenants/legacy-ai/tools/*.json`) and comparing pages.

The stationery is tenant-scoped (`TENANT_SLUG` unset or `legacy-ai`); any other
company keeps the generic renderer in `lib/document-stationery.js`.

## Font licences

- Liberation Sans Regular and Bold (`fonts/LiberationSans-*.ttf`): Liberation
  fonts, copied from the Debian `fonts-liberation` package. Licensed under the
  GNU GPL v2 with the font exception (embedding a font in a document does not
  make the document GPL).
- Linux Libertine G Regular (`fonts/LinLibertine-Regular.ttf`): © 2003-2009
  Philipp H. Poll, dual-licensed under the GPL v2+ with font exception and the
  SIL Open Font License 1.1. Converted from the Debian `fonts-linuxlibertine`
  OpenType file to TrueType outlines and reduced to Latin, punctuation and the
  euro sign so it embeds whole; no glyph was redrawn.
