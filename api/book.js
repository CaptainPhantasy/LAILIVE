import { createBookingPage } from '../lib/booking-page.js';
import { createSiteMailer } from '../lib/site-mail.js';
import { getDb } from '../lib/concierge/database.js';

// Book Online: real free times from the calendar, booked on confirm.
export default { fetch: createBookingPage({ getDb, mail: createSiteMailer() }) };
