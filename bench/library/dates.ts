/**
 * Dates of a case that only make sense near the day of the run, such as "Your machine came three
 * weeks ago". They stand in the texts and patterns of a case as `{{day}}` or `{{day|form}}`:
 *
 *   {{-37}} {{0}} {{+14}}     days from the day of the run
 *   {{thu+2}}                 the Thursday two weeks after this week, which begins on Monday
 *   {{1 February}}            the next 1 February
 *   {{Saturday 12 June}}      the Saturday that is nearest to the next 12 June
 *   {{+2..+35}}               for a check: any of these days, written in English
 *   {{15 May|year-70}}        the year of the next 15 May, less 70
 *
 * A date that means the same on every day stands as it is, such as one in a program.
 */
export const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const write = (options: Intl.DateTimeFormatOptions, locale = 'en-GB') => {
  const format = new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' });
  return (day: number): string => format.format(day).replaceAll(',', '');
};

/** The examples are for 14 January 2027. */
const FORMS: Record<string, (day: number) => string> = {
  /** 14 January */
  day: write({ day: 'numeric', month: 'long' }),
  /** January 14 */
  us: write({ month: 'long', day: 'numeric' }, 'en-US'),
  /** Thursday 14 January */
  named: write({ weekday: 'long', day: 'numeric', month: 'long' }),
  /** Thursday 14 January 2027 */
  full: write({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
  /** 14 January 2027 */
  dated: write({ day: 'numeric', month: 'long', year: 'numeric' }),
  /** 14. Januar 2027 */
  de: write({ day: 'numeric', month: 'long', year: 'numeric' }, 'de-DE'),
  /** 2027-01-14 */
  iso: (day) => new Date(day).toISOString().slice(0, 10),
  weekday: write({ weekday: 'long' }),
  month: write({ month: 'long' }),
  year: write({ year: 'numeric' }),
  /** 14 */
  number: (day) => String(new Date(day).getUTCDate()),
};

/** 0 for Monday. */
const weekdayOf = (day: number): number => (new Date(day).getUTCDay() + 6) % 7;

function findDay(words: string, today: number): number | null {
  if (/^([+-]\d+|0)$/.test(words)) return today + Number(words) * DAY_MS;

  const [, short, weeks] = /^([a-z]{3})([+-]\d+)$/.exec(words) ?? [];
  const inWeek = WEEKDAYS.findIndex((name) => name.slice(0, 3).toLowerCase() === short);
  if (inWeek >= 0) return today + (inWeek - weekdayOf(today) + Number(weeks) * 7) * DAY_MS;

  const [, name, date, monthName = ''] = /^(?:([A-Z][a-z]+) )?(\d{1,2}) ([A-Z][a-z]+)$/.exec(words) ?? [];
  const month = MONTHS.indexOf(monthName);
  if (month < 0 || (name && !WEEKDAYS.includes(name))) return null;
  const now = new Date(today);
  const day = Date.UTC(now.getUTCFullYear() + (month > now.getUTCMonth() ? 0 : 1), month, Number(date));
  if (!name) return day;
  const ahead = (WEEKDAYS.indexOf(name) - weekdayOf(day) + 7) % 7;
  return day + (ahead > 3 ? ahead - 7 : ahead) * DAY_MS;
}

/** The day that a clock on the wall of this computer shows. */
export const dayOf = (now: Date): number => Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());

/** A pattern for "14 January", "14th January", "January 14" and "January 14th" of each of these days. */
function anyDay(from: number, to: number, today: number): string {
  const days = Array.from({ length: to - from + 1 }, (_, i) => {
    const day = today + (from + i) * DAY_MS;
    const date = `${FORMS.number!(day)}(?:st|nd|rd|th)?`;
    return `${date} (?:of )?${FORMS.month!(day)}|${FORMS.month!(day)} ${date}`;
  });
  return `\\b(?:${days.join('|')})\\b`;
}

/** Puts the dates of the day of the run into a text. `today` is what `dayOf` gives. */
export function fillDates(text: string, today: number): string {
  const ranges = text.replace(/\{\{([+-]\d+)\.\.([+-]\d+)\}\}/g, (_, from: string, to: string) =>
    anyDay(Number(from), Number(to), today),
  );
  return ranges.replace(/\{\{([^{}|]+)(?:\|(\w+)|\|year-(\d+))?\}\}/g, (mark, words: string, form = 'day', ago?: string) => {
    const day = findDay(words, today);
    const say = FORMS[form];
    if (day === null || !say) throw new Error(`Nobody knows the date ${mark}.`);
    return ago ? String(Number(FORMS.year!(day)) - Number(ago)) : say(day);
  });
}

/** The same for every text in a case. */
export function fillAllDates<T>(value: T, today: number): T {
  if (typeof value === 'string') return fillDates(value, today) as T;
  if (Array.isArray(value)) return value.map((one: unknown) => fillAllDates(one, today)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fillAllDates(one, today)])) as T;
}
