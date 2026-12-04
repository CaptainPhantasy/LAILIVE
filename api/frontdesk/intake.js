import { createOwnerEmailIntake } from '../../lib/owner-email-intake.js';
import { createOwnerDocumentHandler } from '../../lib/owner-documents.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { createBoardGenerator } from '../../lib/board-generate.js';
import { createVoiceMemoBlog } from '../../lib/voice-memo.js';
import { createDispatcher } from '../../lib/dispatch.js';

const mail = createOwnerMailer();
const generateBoard = createBoardGenerator();
const documents = createOwnerDocumentHandler({ getDb, mail, generateBoard });
// A voice memo attached to his email becomes a blog draft for his approval.
const voiceMemo = createVoiceMemoBlog({ getDb, mail });
export default { fetch: createOwnerEmailIntake({ getDb, documents, mail, generateBoard, voiceMemo, dispatcher: createDispatcher({ getDb, mail }) }) };
