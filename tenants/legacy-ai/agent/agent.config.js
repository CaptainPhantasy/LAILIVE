// ============================================================================
//  Darla — Legacy AI's phone receptionist
//  This one file is everything that makes this receptionist hers.
//  To build a new receptionist for another tenant, copy tenants/_template/agent/
//  (not this folder) and follow the README there.
//
//  How the pieces fit:
//    • Plain values live here (names, hours, voice, call limit, word lists, on/off switches).
//    • Everything Darla is told to do lives as readable text in ./prompts/.
//    • What she can look up on a call lives in ./knowledge.md.
//    • The company record in the platform console (/admin) can still override
//      the receptionist's name, greeting, hours and company name without a deploy.
//  The code that reads this file is lib/agent-profile.js. A typo here fails the
//  test suite (npm test) before anything deploys.
// ============================================================================

export default {
  // Which tenant this belongs to. Must match the folder name under tenants/.
  slug: 'legacy-ai',

  // ── Who she is ────────────────────────────────────────────────────────────
  // These are the built-in values. A company record in /admin wins over them.
  identity: {
    receptionistName: 'Darla',
    company: 'Legacy AI',
    // The long form of the company name used in the receptionist prompt.
    companyLongName: 'Legacy AI Solutions',
    // Who callers leave messages for, and how they reach the company directly.
    ownerName: 'Douglas',
    publicPhone: '(812) 412-3454',
    publicEmail: 'douglas@legacyai.space',
  },

  // First words every caller hears.
  greeting: "Thank you for calling Legacy AI. I'm Darla, the AI receptionist. How can I help?",
  // true: callers can't talk over the greeting, so everyone hears that she is an AI receptionist.
  greetingNoBarge: true,
  // The clock check_time answers in, and the zone appointments are read in.
  timezone: 'America/Indiana/Indianapolis',

  // The one sentence she says before saving a message; it is also stored with
  // the request as what the caller heard.
  messageNotice: "I'll pass your name, email and request along so {{company}} can get back to you.",

  // What she says while a tool runs, so the caller never hears dead air.
  // Keys are language codes from "languages" below.
  fillers: {
    check_availability: { 'en-US': ['Let me check the calendar.', 'One moment while I look at open times.'], 'es-US': ['Déjeme revisar el calendario.', 'Un momento, busco los horarios libres.'] },
    book_appointment: { 'en-US': ['Booking that now.', 'Putting that on the calendar.'], 'es-US': ['Lo reservo ahora.', 'Lo anoto en el calendario.'] },
    save_request: { 'en-US': ['Saving that for Douglas.', 'Writing that down for Douglas.'], 'es-US': ['Lo guardo para Douglas.', 'Lo anoto para Douglas.'] },
  },

  // Working hours, in the exact words she says. Live calendar booking offers
  // one-hour appointments inside these hours ("Monday–Friday, 8am–5pm" style:
  // one day range, one time range). Hours that don't read that way, here or in
  // /admin, pause booking and she takes appointment requests instead.
  hours: 'Monday–Friday, 8am–5pm Indiana time',

  // ── How she sounds ────────────────────────────────────────────────────────
  // One entry per language she answers in. Voice ids are SignalWire's
  // ("openai.alloy", "elevenlabs.<voice>", "cartesia.<voice>").
  languages: [
    { name: 'English', code: 'en-US', voice: 'openai.alloy' },
    { name: 'Spanish', code: 'es-US', voice: 'openai.alloy' },
  ],

  // The model her calls run on. DARLA_AI_MODEL in Vercel still overrides it.
  // Must be on SignalWire's supported list (gpt-5-mini/nano retire 2026-12-11).
  model: 'gpt-5.4-mini',

  // ── The prompt ────────────────────────────────────────────────────────────
  // Files from ./prompts/, joined in this order with a blank line between.
  // {{name}} placeholders are filled in by the code; ${global_data.x} ones by
  // SignalWire during the call. A section tied to a feature below is left out
  // when that feature is off.
  prompt: [
    { file: '1-receptionist.md' },
    { file: '2-saving-a-message.md' },
    { file: '3-appointments.md' },
    { file: '4-caller-number.md', feature: 'callerNumber' },
    { file: '5-returning-caller.md', feature: 'returningCallers' },
  ],
  // Pieces dropped into 3-appointments.md as {{bookingRules}}.
  booking: {
    rules: '3a-booking-on.md',
    pausedForCustomHours: '3b-booking-paused-custom-hours.md',
  },
  // What the AI writes up for the owner after each call (the call report).
  callSummary: '6-call-summary.md',

  // ── What she knows ────────────────────────────────────────────────────────
  // Searched on calls with her knowledge tool, 3 results at a time.
  // sha256 pins the file: after editing it, update the hash (npm test tells you the new one).
  knowledge: {
    file: 'knowledge.md',
    sha256: 'b338df3aadb973779091a76d06e3aa0c71ed9f5b1e480b57abe4efc71f44f43c',
    // The tool the receptionist calls to search it, and when to use it.
    searchTool: {
      name: 'search_legacy_ai_knowledge',
      description: 'Search the complete owner-supplied Legacy AI website knowledge, service catalog, engagement terms and contact facts.',
    },
  },

  // ── Saying words right ────────────────────────────────────────────────────
  // How she says words out loud. "replace" is what is written; "with" is how
  // it should sound. Applies to what she says, not what she hears.
  pronunciations: [
    { replace: 'legacyai.space', with: 'Legacy A I dot space' },
    { replace: 'Talley', with: 'Tally' },
    { replace: 'LAILIVE', with: 'Legacy A I Live' },
  ],

  // ── Hearing words right ───────────────────────────────────────────────────
  // Fixes for what speech recognition gets wrong, applied before she reads it.
  // "pattern" is a regular expression (case is ignored); "replace" is the fix.
  mishearings: [
    { pattern: '\\blegacy (eye|aye)\\b', replace: 'Legacy AI' },
  ],

  // ── Features (true = on) ──────────────────────────────────────────────────
  features: {
    // A yes/no check by SignalWire's decision model that the caller really
    // agreed, before save_request or book_appointment runs.
    confirmationCheck: true,
    // She sees the caller ID, confirms it, and saves the confirmed number.
    callerNumber: true,
    // She gets the last call's summary for this number.
    returningCallers: true,
    // book_appointment starts switched off and turns on only after
    // check_availability returns real open times from the calendar.
    calendarFirst: true,
  },

  // The questions for the confirmation check, and what she hears if the answer is no.
  confirmationCheck: {
    threshold: 0.8,
    save: {
      question: 'In `conversation`, after the details were read back, did the caller ask for, or clearly agree to, Douglas following up with the name, email and request in `proposed_function`?',
      onFail: 'save_request was not run: the caller has not clearly agreed yet. Read the name, email and request back and ask whether to save them. Nothing was saved (saved=false).',
    },
    book: {
      question: 'In `conversation`, did the caller clearly say yes to booking the appointment in `proposed_function` after its date, time, name and an email or a callback number were read back?',
      onFail: 'book_appointment was not run: the caller has not clearly agreed yet. Read the time, the name and the email or callback number back and ask whether to book it. Nothing was booked (booked=false).',
    },
  },

  // ── Call limit ────────────────────────────────────────────────────────────
  // After this many minutes she wraps up politely and the call ends.
  // At SignalWire's $0.16/min a 20-minute call costs about $3.33 at most.
  callLimit: {
    minutes: 20,
    wrapUp: '7-call-limit-wrap-up.md',
  },
};
