// A read-only look at the live phone line on SignalWire: what answers the public number,
// the AI agents and scripts on the project, and the latest calls. It reads through the
// server's own SignalWire project token, so the owner needs no SignalWire login, and it
// changes nothing on SignalWire. Passwords and tokens inside any URL or field are hidden
// before anything is shown or emailed.
import { ownDeployment } from './brand.js';

// Legacy AI's own number. A client's copy with no number set says so instead of showing it.
const DEFAULT_PUBLIC_NUMBER = '+18124123454';
const TEXT_MAX = 6000;
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const SECRET_KEY = /(^|_)(pass(word)?|secret|token|api_?key|auth(_user|_password)?|signing_key|credentials?)$/i;

// Hides credentials: user:password@ in a URL, secret-looking query values, and the values
// of secret-looking keys anywhere in an object.
export function redact(value, key = '') {
  if (value == null) return value;
  if (typeof value === 'string') {
    if (key && SECRET_KEY.test(key)) return value ? '(hidden)' : value;
    return value
      .replace(/(https?:\/\/)[^\s/@:]*:[^\s/@]*@/gi, '$1(hidden)@')
      .replace(/([?&](?:pass(?:word)?|secret|token|api_key|key|auth)=)[^&\s"']+/gi, '$1(hidden)');
  }
  if (Array.isArray(value)) return value.map(item => redact(item, key));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  return value;
}
const clip = (text, max = TEXT_MAX) => { const s = String(text ?? ''); return s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters not shown)` : s; };
const digits = value => String(value || '').replace(/\D/g, '');

export async function readPhoneLine({ env = process.env, fetcher = fetch, now = () => new Date() } = {}) {
  const number = env.FRONTDESK_PUBLIC_NUMBER || (ownDeployment(env) ? DEFAULT_PUBLIC_NUMBER : '');
  const host = env.SIGNALWIRE_SPACE_HOST, project = env.SIGNALWIRE_PROJECT_ID, token = env.SIGNALWIRE_API_TOKEN;
  const report = { number, readAt: now().toISOString(), configured: Boolean(number && host && project && token), line: null, resources: null, calls: null };
  if (!report.configured) {
    report.missing = [['FRONTDESK_PUBLIC_NUMBER', number], ['SIGNALWIRE_SPACE_HOST', host], ['SIGNALWIRE_PROJECT_ID', project], ['SIGNALWIRE_API_TOKEN', token]].filter(([, set]) => !set).map(([name]) => name);
    return report;
  }
  const headers = { Authorization: `Basic ${Buffer.from(`${project}:${token}`).toString('base64')}`, Accept: 'application/json' };
  const read = async path => {
    try {
      const response = await fetcher(`https://${host}${path}`, { headers, signal: AbortSignal.timeout(10000) });
      if (response.status === 401 || response.status === 403) return { error: `SignalWire refused the server's token here (${response.status}). The token may lack the Calling scope.` };
      if (!response.ok) return { error: `SignalWire answered ${response.status}.` };
      return { body: await response.json() };
    } catch (error) { return { error: `SignalWire could not be reached: ${error?.message || 'error'}` }; }
  };
  const [numbers, resources, logs] = await Promise.all([
    read(`/api/relay/rest/phone_numbers?filter_number=${encodeURIComponent(number)}`),
    read('/api/fabric/resources?page_size=100'),
    read('/api/voice/logs?page_size=20'),
  ]);
  if (numbers.error) report.line = { error: numbers.error };
  else {
    const row = (numbers.body?.data || []).find(entry => digits(entry?.number) === digits(number));
    // Every call_* setting that is filled in: these say what answers the number.
    report.line = row ? { name: row.name || '', handler: row.call_handler || null, settings: redact(Object.fromEntries(Object.entries(row).filter(([k, v]) => k.startsWith('call_') && v !== null && v !== '' && v !== false))) } : { error: `${number} is not on this SignalWire project.` };
  }
  report.resources = resources.error ? { error: resources.error } : (resources.body?.data || []).map(item => {
    const detail = item[item.type] && typeof item[item.type] === 'object' ? redact(item[item.type]) : null;
    return { id: item.id, type: item.type, name: item.display_name || '', updatedAt: item.updated_at || null, detail };
  });
  report.calls = logs.error ? { error: logs.error } : (logs.body?.data || []).map(call => ({ at: call.created_at, direction: call.direction || '', from: call.from || '', to: call.to || '', status: call.status || '', seconds: Number.isFinite(Number(call.duration)) ? Number(call.duration) : null, type: call.type || '' }));
  return report;
}

// The same report in plain words, for the page and the email.
export function phoneLineText(report) {
  const lines = [`${report.number ? `Phone line ${report.number}` : 'No business number is set up here yet'}, read ${new Date(report.readAt).toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', dateStyle: 'medium', timeStyle: 'short' })} (Indiana time). Read only: nothing on SignalWire was changed.`, ''];
  if (!report.configured) {
    lines.push(`This deployment has no SignalWire credentials, so the line could not be read. Missing: ${report.missing.join(', ')}.`);
    return lines.join('\n');
  }
  lines.push('WHAT ANSWERS THE NUMBER');
  if (report.line.error) lines.push(report.line.error);
  else {
    lines.push(`Handler: ${report.line.handler || 'none (calls go unanswered)'}${report.line.name ? ` · number name: ${report.line.name}` : ''}`);
    for (const [key, value] of Object.entries(report.line.settings)) lines.push(`  ${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`);
  }
  lines.push('', 'AGENTS AND SCRIPTS ON THE PROJECT');
  if (report.resources.error) lines.push(report.resources.error);
  else if (!report.resources.length) lines.push('None.');
  else for (const item of report.resources) {
    lines.push(`- ${item.name || '(no name)'} · ${item.type} · ${item.id}${item.updatedAt ? ` · changed ${item.updatedAt}` : ''}`);
    if (item.detail) lines.push(clip(JSON.stringify(item.detail, null, 2)).split('\n').map(line => `    ${line}`).join('\n'));
  }
  lines.push('', 'LATEST CALLS (newest first)');
  if (report.calls.error) lines.push(report.calls.error);
  else if (!report.calls.length) lines.push('None.');
  else for (const call of report.calls) lines.push(`- ${call.at} · ${call.direction} · ${call.from} to ${call.to} · ${call.status}${call.seconds != null ? ` · ${call.seconds}s` : ''}`);
  return lines.join('\n');
}

// GET shows the report; POST also emails it to the owner's own address, nowhere else.
export function createPhoneLineHandler({ requireOwner, mail, env = process.env, fetcher = fetch, now = () => new Date() } = {}) {
  return async request => {
    try {
      if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      const report = await readPhoneLine({ env, fetcher, now });
      const text = phoneLineText(report);
      if (request.method === 'GET') return json({ report, text });
      let sent = false;
      try { sent = await mail({ subject: report.number ? `Phone line setup for ${report.number}` : 'Phone line setup', body: text }) !== false; } catch { sent = false; }
      return json({ report, text, sent, said: sent ? 'Emailed to your owner address. Nothing on SignalWire was changed.' : 'The email could not be sent; the report is shown here instead. Nothing on SignalWire was changed.' });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The phone line could not be read right now. Try again in a minute.' }, status);
    }
  };
}
