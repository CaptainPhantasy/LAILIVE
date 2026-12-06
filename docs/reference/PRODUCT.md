# Product

<!-- impeccable:product-schema 1 -->

Written 2026-12-03 for the platform console work (legacyai.space/admin). Facts marked **[stated]** come from Douglas's own words as recorded in his memory and project notes; facts marked **[inferred]** were read from this repository and need his confirmation. The interview round was replaced by these records because the work was ordered to run without stopping; the substitution is disclosed in the console fix report.

## Platform

web

## Users

- **Platform owner (Douglas), the only console user.** [stated] He runs the multi-tenant platform behind LAILIVE, named Easy Street, from its admin console as platform admin, configuring client companies there. Clients never get a dashboard; they control LAILIVE by email or by calling Darla, the receptionist. [inferred] He opens the console in short sessions, often from his phone, to add a company, change a setting, issue a FlipSpeak crew code, or check that the deployment is healthy.
- **Client companies (not console users).** [stated] Small service businesses, ten or fewer employees down to solo owners. Legacy AI is company one; Precision Sewer Inspection and Simple Man are next.

## Product Purpose

[stated] LAILIVE is a natural-language receptionist and personal assistant for small businesses, reached by phone voice or email, covering the services listed on legacyai.space (quotes on letterhead, invoices, payment tracking, marketing materials, competitor research and more). The console is where the platform owner keeps each client company's record and switches its services and perks. Success: he can add or change a company, and see whether the platform is healthy, in under a minute and without help.

## Positioning

[stated] One assistant, reached by phone or email, that does the office work of a small trade business on the company's own letterhead. Clients never learn software; the owner operates everything for them.

## Operating Context

- [inferred] One Vercel deployment and one database per client (SSOT, verified 2026-12-03). The console on legacyai.space keeps the company records stored in this deployment's database; Payments and live health belong to the company this deployment runs as (TENANT_SLUG, default legacy-ai).
- [stated] Payment credentials must be addable and testable by the admin or the client themselves, with no developer step.
- [stated] FlipSpeak, his translation app, is a Legacy AI-branded perk; each company gets one crew code.
- [inferred] The console opens only with his /owner sign-in (PR 48); there is no second password.

## Capabilities and Constraints

- Company record: name, short name (slug), domain, logo, brand colour, time zone, owner contacts, receptionist name, greeting and hours, services switched on, plan, status, setup notes.
- [stated] Pricing: each service $100 a month for basic usage; any six services for $499.99 a month; premium, pro and enterprise tiers above; one-year contract, paid monthly on the 1st.
- [inferred] The console switches five service groups today (receptionist, personal assistant, calendar booking, invoicing assistant, media content); the bundle covers any six of the services on the site.
- Undecided: whether the $500 bundle includes 1,000 AI minutes (asked 2026-12-03, unanswered).

## Brand Commitments

- [stated] The platform is named Easy Street. The client-facing brand is Legacy AI, legacyai.space.
- [inferred] The legacyai.space site defines the incumbent visual world (dist/design.css): paper, ink and moss, Fraunces display with Inter text, JetBrains Mono for figures, 4 px radius, 220 ms ease.
- [stated] Never call him Floyd; he is Douglas. No emojis, no cyberpunk styling (his CLAUDE.md rule 32).

## Evidence on Hand

Real company records exist only in production. Console renders use labelled test data. No customer counts, revenue figures or testimonials may be invented.

## Product Principles

1. Under-promise and over-deliver: the console states only what it can check, and says when something is unchecked.
2. No step is pushed onto the owner to cover a gap in the build.
3. Plain words over developer words.
4. Every change is reversible from the console itself.

## Accessibility & Inclusion

WCAG 2.2 AA: 4.5:1 text contrast, 3:1 control edges, 44 px touch targets, 16 px inputs on phones, keyboard reachable, reduced motion honoured.
