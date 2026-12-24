import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { consent, catalog } from './concierge/contracts.js';
import { createStore } from './concierge/store.js';

// The practice copy's records: a small database in this server's memory, empty at the
// start and gone when the server stops. It has no address and no key.
const pg = new PGlite();
// Each file is named in full, so the hosting service sees that this code needs it.
for (const file of [new URL('../migrations/0000_legacy_crm.sql', import.meta.url), new URL('../migrations/0001_visitor_contacts.sql', import.meta.url), new URL('../migrations/0002_private_tables.sql', import.meta.url)]) await pg.exec(await readFile(file, 'utf8'));
export const practiceDb = drizzle(pg);

const store = createStore(practiceDb);
// Each address of the practice copy can run on its own server with its own memory, so an
// inquiry made at one is not known at the next. A made-up one stands in for it.
export const practiceStore = {
  ...store,
  async getInquiry(id) {
    const found = await store.getInquiry(id);
    if (found) return found;
    const contact = randomUUID();
    await practiceDb.execute(sql`INSERT INTO legacy_contacts(id,name,email,company) VALUES (${contact}::uuid,'Practice Visitor','visitor@example.com','Practice Company')`);
    await practiceDb.execute(sql`INSERT INTO legacy_inquiries(id,contact_id,message,catalog_version) VALUES (${id}::uuid,${contact}::uuid,'A made-up inquiry.',${catalog.version})`);
    await practiceDb.execute(sql`INSERT INTO legacy_consent_events(id,inquiry_id,contact_id,purpose,channel,choice,notice_version,notice_text,action) VALUES (${randomUUID()}::uuid,${id}::uuid,${contact}::uuid,'inquiry-reply','email','granted',${consent.version},${consent.inquiryText},'visitor-confirmed-inquiry-submit')`);
    return store.getInquiry(id);
  },
};
