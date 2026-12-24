import { bookOnline, ownDeployment } from './brand.js';

// The parts of Legacy AI's own public website (The Board, the website assistant and its chat,
// voice-to-report, the call-back demo, the blog, FlipSpeak). Easy Street on a client's
// deployment is its own application and never part of anyone's website, so they are not there.
export const ownSiteOnly = (handler, env = process.env) => (request, ...rest) => ownDeployment(env)
  ? handler(request, ...rest)
  : Response.json({ error: 'Not found.' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });

export const whereBookingIsOpen = (handler, env = process.env) => async (request, ...rest) => bookOnline(env) ? handler(request, ...rest) : Response.json({ error: 'Not found.' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
