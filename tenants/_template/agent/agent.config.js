// ============================================================================
//  TEMPLATE — a new tenant's phone receptionist
//  Copy this whole folder to tenants/<slug>/agent/, then change every value
//  marked EDIT ME. The README in this folder walks through it step by step.
//
//  How the pieces fit:
//    • Plain values live here (names, hours, voice, call limit, word lists, on/off switches).
//    • Everything the receptionist is told to do lives as readable text in ./prompts/.
//      {{name}} placeholders in those files are filled from the values below.
//    • What the receptionist can look up on a call lives in ./knowledge.md.
//    • The tenant's company record in the platform console (/admin) can still
//      override the receptionist's name, greeting, hours and company name.
//  The code that reads this file is lib/agent-profile.js. A mistake here fails
//  the test suite (npm test) before anything deploys.
// ============================================================================

export default {
  // EDIT ME: the tenant's slug, the same as its folder name and its /admin record.
  slug: 'example-company',

  // ── Who the receptionist is ───────────────────────────────────────────────
  identity: {
    receptionistName: 'Riley',               // EDIT ME
    company: 'Example Company',              // EDIT ME: the short name callers hear
    companyLongName: 'Example Company LLC',  // EDIT ME: the full name
    ownerName: 'Alex',                       // EDIT ME: who messages are for
    publicPhone: '(555) 010-0100',           // EDIT ME
    publicEmail: 'hello@example.com',        // EDIT ME
  },

  // First words every caller hears.
  greeting: "Thank you for calling Example Company. I'm Riley, the AI receptionist. How can I help?", // EDIT ME
  greetingNoBarge: true, // callers hear the whole greeting, including that it's an AI receptionist
  timezone: 'America/Indiana/Indianapolis', // EDIT ME if the business is elsewhere

  // The one sentence said before saving a message (also stored as what the caller heard).
  messageNotice: "I'll pass your name, email and request along so {{company}} can get back to you.",

  // What the receptionist says while a tool runs. Keys are language codes from "languages".
  fillers: {
    check_availability: { 'en-US': ['Let me check the calendar.'] },
    book_appointment: { 'en-US': ['Booking that now.'] },
    save_request: { 'en-US': ['Saving that now.'] },
  },

  // Working hours, in the exact words the receptionist says.
  // One day range and one time range, e.g. "Monday–Friday, 8am–5pm"; booking pauses otherwise.
  hours: 'Monday–Friday, 8am–5pm', // EDIT ME

  // ── How the receptionist sounds ───────────────────────────────────────────
  // One entry per language. Voice ids are SignalWire's ("openai.alloy",
  // "elevenlabs.<voice>", "cartesia.<voice>"); standard voices are included in
  // SignalWire's per-minute price.
  languages: [
    { name: 'English', code: 'en-US', voice: 'openai.alloy' },
  ],

  // The model calls run on. Must be on SignalWire's supported list.
  model: 'gpt-5.4-mini',

  // ── The prompt ────────────────────────────────────────────────────────────
  // Files from ./prompts/, joined in this order with a blank line between.
  prompt: [
    { file: '1-receptionist.md' },
    { file: '2-saving-a-message.md' },
    { file: '3-appointments.md' },
    { file: '4-caller-number.md', feature: 'callerNumber' },
    { file: '5-returning-caller.md', feature: 'returningCallers' },
  ],
  booking: {
    rules: '3a-booking-on.md',
    pausedForCustomHours: '3b-booking-paused-custom-hours.md',
  },
  callSummary: '6-call-summary.md',

  // ── What the receptionist knows ───────────────────────────────────────────
  // After editing knowledge.md, run npm test: it prints the new sha256 to paste here.
  knowledge: {
    file: 'knowledge.md',
    sha256: '58533a7b744a488bffa648a8f182f237db53f17a4b72ce4b1d551eea16dd9275',
    // The tool the receptionist calls to search it, and when to use it.
    searchTool: {
      name: 'search_knowledge',
      description: 'Search the business knowledge: services, service area, hours, policies and common questions.',
    },
  },

  // ── Saying words right ────────────────────────────────────────────────────
  // "replace" is what is written; "with" is how it should sound.
  pronunciations: [
    // { replace: 'examplecompany.com', with: 'example company dot com' },
  ],

  // ── Hearing words right ───────────────────────────────────────────────────
  // "pattern" is a regular expression (case is ignored); "replace" is the fix.
  mishearings: [
    // { pattern: '\\bexample compony\\b', replace: 'Example Company' },
  ],

  // ── Features (true = on) ──────────────────────────────────────────────────
  features: {
    confirmationCheck: true, // a yes/no check that the caller agreed before a save or booking
    callerNumber: true,      // confirm the caller ID and save the confirmed number
    returningCallers: true,  // give the receptionist the last call's summary for this number
    calendarFirst: true,     // booking stays off until real open times come back
  },

  confirmationCheck: {
    threshold: 0.8,
    save: {
      question: 'In `conversation`, after the details were read back, did the caller ask for, or clearly agree to, a follow-up with the name, email and request in `proposed_function`?',
      onFail: 'save_request was not run: the caller has not clearly agreed yet. Read the name, email and request back and ask whether to save them. Nothing was saved (saved=false).',
    },
    book: {
      question: 'In `conversation`, did the caller clearly say yes to booking the appointment in `proposed_function` after its date, time, name and an email or a callback number were read back?',
      onFail: 'book_appointment was not run: the caller has not clearly agreed yet. Read the time, the name and the email or callback number back and ask whether to book it. Nothing was booked (booked=false).',
    },
  },

  // ── Call limit ────────────────────────────────────────────────────────────
  // After this many minutes the receptionist wraps up politely and the call ends.
  callLimit: {
    minutes: 20,
    wrapUp: '7-call-limit-wrap-up.md',
  },
};
