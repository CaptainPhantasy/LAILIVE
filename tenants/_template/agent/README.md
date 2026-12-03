# Template: a new receptionist in 7 steps

This folder is a complete, working receptionist with placeholder values. Copy it; don't edit it in place.

```mermaid
flowchart TD
  A["1. Copy this folder to<br/>tenants/&lt;slug&gt;/agent/"] --> B["2. Edit agent.config.js<br/>(every EDIT ME)"]
  B --> C["3. Write prompts/1-receptionist.md<br/>and knowledge.md"]
  C --> D["4. Register the folder<br/>in lib/agent-profile.js"]
  D --> E["5. npm test<br/>(paste the knowledge hash it prints)"]
  E --> F["6. Create the tenant's record in /admin<br/>and deploy with TENANT_SLUG=&lt;slug&gt;"]
  F --> G["7. Point the tenant's number at<br/>/api/receptionist-agent and place a test call"]
```

1. **Copy.** `cp -r tenants/_template/agent tenants/<slug>/agent` — `<slug>` is lowercase letters, numbers and hyphens, the same slug the tenant has in the platform console (`/admin`).
2. **Edit `agent.config.js`.** Change every value marked `EDIT ME`: `slug`, the names, phone and email, greeting, hours, languages and voice. Add the words the receptionist should pronounce a certain way (`pronunciations`) and the words speech recognition gets wrong (`mishearings`). Switch features on or off.
3. **Write the prompts and knowledge.** `prompts/1-receptionist.md` says what the business is and the only prices the receptionist may say. `knowledge.md` holds what it can look up, one `## ` heading per topic. `{{receptionistName}}`, `{{company}}`, `{{companyLongName}}`, `{{ownerName}}`, `{{publicPhone}}`, `{{publicEmail}}` and `{{hours}}` are filled from the config.
4. **Register.** In `lib/agent-profile.js`, add one import and one entry to `PROFILES`:
   ```js
   import acme from '../tenants/acme-plumbing/agent/agent.config.js';
   export const PROFILES = { 'legacy-ai': legacyAi, 'acme-plumbing': acme };
   ```
5. **Test.** `npm test`. The first run tells you the `knowledge.sha256` to paste into the config; a typo anywhere fails with the field named.
6. **Record and deploy.** Create the tenant's company record in `/admin` (owner email, mobile, receptionist name and greeting), then deploy the tenant's instance with `TENANT_SLUG=<slug>`. The record can change the name, greeting, hours and company later without a deploy.
7. **Go live.** Set `DARLA_LIVE_AGENT_ENABLED=true` for that instance, point the tenant's number at `https://<their domain>/api/receptionist-agent` (basic auth `receptionist` + the webhook secret), and place one test call before announcing it.

What stays shared for every tenant: the tools' code (saving a request, the calendar, the knowledge search), the consent notice, owner mode after the PIN, and the safety rules in the code. Those change in `lib/`, with tests, for everyone at once.
