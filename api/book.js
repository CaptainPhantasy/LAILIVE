import { createBookingPage } from '../lib/booking-page.js';
import { createOwnerMailer } from '../lib/assistant.js';
import { getDb } from '../lib/concierge/database.js';
import { whereBookingIsOpen } from '../lib/own-site-only.js';

// Book Online: real free times from the client's calendar, booked on confirm.
export default { fetch: whereBookingIsOpen(createBookingPage({ getDb, mail: createOwnerMailer() })) };
