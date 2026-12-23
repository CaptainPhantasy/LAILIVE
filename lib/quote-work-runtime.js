import { createQuoteWork } from './quote-work.js';
import { createOwnerDocumentHandler } from './owner-documents.js';
import { createDispatcher } from './dispatch.js';

// The quote-to-work engine as the live server runs it: drafts and sends go through the
// owner documents path (the same checks and the same customer email as Approve), and a
// scheduled job goes to the dispatcher like any other new job.
export function quoteWorkFor({ getDb, mail, env = process.env, now = Date.now, stripeFetch = fetch }) {
  const documents = createOwnerDocumentHandler({ getDb, mail, env, now, stripeFetch });
  return createQuoteWork({ getDb, mail, env, now, documents, dispatcher: createDispatcher({ getDb, mail, env }), stripeFetch });
}
