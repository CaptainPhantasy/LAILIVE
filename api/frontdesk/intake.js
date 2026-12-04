import { createOwnerEmailIntake } from '../../lib/owner-email-intake.js';
import { createOwnerDocumentHandler } from '../../lib/owner-documents.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { createBoardGenerator } from '../../lib/board-generate.js';
import { createDispatcher } from '../../lib/dispatch.js';

const mail = createOwnerMailer();
const generateBoard = createBoardGenerator();
const documents = createOwnerDocumentHandler({ getDb, mail, generateBoard });
export default { fetch: createOwnerEmailIntake({ getDb, documents, mail, generateBoard, dispatcher: createDispatcher({ getDb, mail }) }) };
