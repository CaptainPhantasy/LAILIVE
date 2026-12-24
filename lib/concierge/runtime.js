import { waitUntil } from '@vercel/functions'
import { getStore } from './database.js'
import { createGeneration } from './generation.js'
import { createHandlers } from './handlers.js'
import { createInquiryNotice } from '../inquiry-notice.js'
import { createSiteMailer } from '../site-mail.js'
import { isPractice, practiceGeneration } from '../practice.js'

const notice = createInquiryNotice({ mail: createSiteMailer() })
export const conciergeHandlers = createHandlers({ getStore, generation: isPractice() ? practiceGeneration : createGeneration(), tellOwner: inquiry => waitUntil(notice(inquiry)) })
