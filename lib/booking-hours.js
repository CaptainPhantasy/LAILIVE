// Turn the working hours a receptionist states ("Monday–Friday, 8am–5pm
// Indiana time") into the booking engine's schedule, so live booking offers
// exactly those hours. Hours that don't read as one day range and one time
// range return null, and booking pauses: she takes an appointment request
// instead of guessing (rigid fix 11, 2026-12-03).

const DAYS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
const DAY = '(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)';
const TIME = '(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|noon)?';
const RANGE = '\\s*(?:-|–|—|to|through|thru|until)\\s*';
const PATTERN = new RegExp(`^\\s*${DAY}${RANGE}${DAY}\\s*[,:]?\\s*(?:from\\s+)?${TIME}${RANGE}${TIME}\\b`, 'i');

const minutesOf = (hour, minute, meridiem) => {
  let h = Number(hour);
  const m = Number(minute || 0);
  const tag = String(meridiem || '').toLowerCase().replace(/\./g, '');
  if (h > 23 || m > 59) return null;
  if (tag === 'noon') return h === 12 && !m ? 720 : null;
  if (tag === 'am') { if (h < 1 || h > 12) return null; if (h === 12) h = 0; }
  else if (tag === 'pm') { if (h < 1 || h > 12) return null; if (h !== 12) h += 12; }
  return h * 60 + m;
};

/** { days: [1..5], start: 480, end: 1020 } for "Monday–Friday, 8am–5pm", or null. */
export function parseBookingHours(text) {
  const words = String(text || '').replace(/^\s*(?:weekdays|week days)\b/i, 'Monday–Friday').replace(/^\s*(?:daily|every day|7 days a week|seven days a week)\b/i, 'Sunday–Saturday');
  const match = PATTERN.exec(words);
  if (!match) return null;
  const [, fromDay, toDay, h1, m1, t1, h2, m2, t2] = match;
  const first = DAYS[fromDay.toLowerCase()], last = DAYS[toDay.toLowerCase()];
  // Times without am/pm read the way people say business hours: "8–5" is
  // 8am to 5pm, and "1–5pm" is 1pm to 5pm.
  const startTag = t1 || (/p/i.test(t2 || '') && Number(h1) < Number(h2) ? 'pm' : Number(h1) <= 12 && Number(h1) >= 6 ? 'am' : '');
  const endTag = t2 || (Number(h2) <= 12 && (Number(h2) < Number(h1) || Number(h2) <= 7) ? 'pm' : '');
  const start = minutesOf(h1, m1, startTag);
  const end = minutesOf(h2, m2, endTag);
  if (first === undefined || last === undefined || start === null || end === null || end - start < 60) return null;
  // Anything after the range other than a time zone name ("Indiana time",
  // "Eastern", "ET") is another rule, such as a lunch closure or a short Friday,
  // that one window can't hold: booking pauses rather than ignore it.
  const rest = words.slice(match.index + match[0].length);
  if (!/^[\s,.;()-]*(?:(?:indiana|eastern|central|local|et|ct|est|cst|edt|cdt)\b[\s.]*(?:time|standard time|daylight time)?)?[\s,.;()]*$/i.test(rest)) return null;
  const days = [];
  for (let day = first; ; day = (day + 1) % 7) { days.push(day); if (day === last || days.length === 7) break; }
  return { days, start, end };
}

/** How the schedule reads in a prompt: "Monday–Friday, 8am–5pm". */
export function describeBookingHours({ days, start, end }) {
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const clock = minutes => {
    const h = Math.floor(minutes / 60), m = minutes % 60, tag = h < 12 ? 'am' : 'pm';
    return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${tag}`;
  };
  const span = days.length === 1 ? names[days[0]] : `${names[days[0]]}–${names[days[days.length - 1]]}`;
  return `${span}, ${clock(start)}–${clock(end)}`;
}
