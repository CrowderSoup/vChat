// Suggested actions (design screen 13): what to offer under a received
// message. Pure functions, so they can be tested: the phrase rules for tasks
// here, the dates and addresses from the phone's own model (ML Kit, through
// Rust). Everything runs on the phone; message text never leaves it.

/** Something the phone's model found in a message (UTF-16 offsets). */
export type Entity = {
  type: 'datetime' | 'address' | 'phone' | 'tracking' | 'email' | 'url' | string;
  start: number;
  end: number;
  text: string;
  datetime_ms?: number;
  granularity?: 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute' | 'second' | string;
};

export type TaskIdea = { title: string; due: string | null };

export type Suggestion =
  | {
      kind: 'calendar';
      label: string;
      title: string;
      begin: number;
      end: number;
      allDay: boolean;
      location: string | null;
    }
  | { kind: 'task'; label: string; title: string; due: string | null }
  | { kind: 'map'; label: string; address: string };

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** YYYY-MM-DD in local time. */
export function isoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

// Things you'd ask someone to do. "Can you believe…" or "could you see it?"
// aren't tasks, so "can you…" needs one of these verbs.
const VERBS =
  'grab|pick up|pick|buy|get|call|text|email|book|schedule|order|bring|take|drop off|drop|pay|send|mail|return|renew|fix|clean|wash|feed|walk|start|make|cook|check on|check|sign|fill out|fill|put|move|clear|empty|water|charge|cancel|reschedule|print|find|look into|look for|set up|sort|pack|help|stop by|swing by|run to|load|unload|vacuum|mow|change|replace|ask|tell|remind';
// At the start of a sentence, only clear errands: "Get home safe" and
// "Take care" aren't tasks.
const ERRANDS = 'pick up|grab|buy|order|book|call|schedule|renew|pay|return|mail|drop off';
// The same, matched as typed: "Pick up milk", not "Book club is Tuesday"
// or "Return of the Jedi". The thing after it starts lowercase (or a
// number) and isn't one of the words that make the verb a noun.
const ERRANDS_CASED = ERRANDS.split('|')
  .map((v) => `[${v[0].toUpperCase()}${v[0]}]${v.slice(1)}`)
  .join('|');
const NOT_AN_OBJECT = 'club|clubs|of|was|is|are|were|has|had|will|night|day|list|fair|store|shop|report|signing|policy';

const REQUESTS: RegExp[] = [
  // "can you grab dog food", "could you please call the vet"
  new RegExp(`\\b(?:can|could|would|will) you\\s+(?:please\\s+|pls\\s+|also\\s+)?((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  // Reminders: "remind me to" takes any verb; the others need an errand
  // ("I need you to know…", "remember to breathe" aren't tasks).
  /\bremind me to\s+([^.?!;\n]+)/i,
  new RegExp(`\\b(?:don'?t|do not) forget to\\s+((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  new RegExp(`\\bremember to\\s+((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  new RegExp(`\\bneed you to\\s+((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  new RegExp(`\\bwe need to\\s+((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  // "please pick up milk", or a sentence that starts "Pick up milk".
  new RegExp(`\\bplease\\s+((?:${VERBS})\\b[^.?!;\\n]*)`, 'i'),
  new RegExp(`(?:^|[.?!]\\s+)((?:${ERRANDS_CASED})\\s+(?!(?:${NOT_AN_OBJECT})\\b)[a-z0-9][^.?!;\\n]*)`),
];
// Sayings, not errands: "will you get home safe?", "could you make it to
// dinner?", "please take care of yourself", "tell me…".
const IDIOM =
  /^(?:(?:get|make|take)\s+(?:home|back|here|there|it\b|care|a load|some rest|rest|some sleep|sure|ready|better|well|going|along|over|it easy|a break|fun)|(?:tell|help|ask)\s+me\b)/i;

// "we need milk", "we're out of coffee" (a thing, not a verb): buy it. Only
// in a short message, and not for "we need more time", "…help", "…it".
const NEED_THING = /\bwe(?:'re| are)? (?:need|out of)\s+(?!to\b|you\b)((?:more\s+)?[a-z][^.?!;,\n]*)/i;
const NOT_A_THING =
  /^(?:(?:a|an|some|more|the|any)\s+)*(?:it|them|this|that|these|those|him|her|us|me|help|time|rest|break|vacation|holiday|sleep|space|talk|minute|moment|money|advice|answers?|plan|nap|date|night|day|word|chat|hug|love|to)\b/i;

// Said about when, not what: they go from the title (and set the due date).
const TAIL =
  /(?:\s*,?\s*(?:on (?:the|your) way home|when you get home|on your way back|after work|after school|tonight|today|this (?:morning|afternoon|evening|week(?:end)?)|tomorrow(?: morning| afternoon| night)?|(?:on |by |before |this |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|by (?:the )?end of (?:the )?(?:day|week)|asap|please|pls|plz|for me|for us|thanks|thank you|thx|too|as well|again|real quick|when you can|if you can|if you get a chance|sometime)\s*)+$/i;
const NOISE = /[\s,.!?;:~)…]+$/;
const EMOJI = /[\p{Extended_Pictographic}️‍]+/gu;

/** A request or reminder in a message, as a task: "Also can you grab dog
 * food on the way home?" → "Grab dog food", due today. */
export function taskFrom(text: string, now: Date = new Date()): TaskIdea | null {
  const body = text.replace(EMOJI, ' ').replace(/[‘’]/g, "'").trim();
  let phrase: string | null = null;
  for (const re of REQUESTS) {
    const match = re.exec(body);
    if (match && !IDIOM.test(match[1].trim())) {
      phrase = match[1];
      break;
    }
  }
  let buy = false;
  if (!phrase && body.split(/\s+/).length <= 8) {
    const thing = NEED_THING.exec(body);
    if (thing && !NOT_A_THING.test(thing[1].trim())) {
      phrase = thing[1];
      buy = true;
    }
  }
  if (!phrase) return null;
  let title = phrase.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) title = title.replace(NOISE, '').replace(TAIL, '').replace(NOISE, '');
  title = title.replace(/^(?:please|pls|also|just)\s+/i, '');
  if (buy) title = `Buy ${title.replace(/^more\s+/i, '')}`;
  if (title.length < 3) return null;
  if (title.length > 80) title = `${title.slice(0, 79).replace(/\s+\S*$/, '')}…`;
  return { title: title[0].toUpperCase() + title.slice(1), due: dueFrom(text, now) };
}

/** When a task is for, from words like "tonight", "tomorrow", "Friday". */
export function dueFrom(text: string, now: Date = new Date()): string | null {
  const t = text.toLowerCase();
  if (/\btomorrow\b/.test(t)) return isoDate(addDays(now, 1));
  if (/\b(on (the|your) way home|when you get home|tonight|today|this (morning|afternoon|evening)|after work|asap)\b/.test(t))
    return isoDate(now);
  const day = /\b(next )?(sun|mon|tues|wednes|thurs|fri|satur)day\b/.exec(t);
  if (day) {
    const want = DAYS.findIndex((d) => d.startsWith(day[2]));
    let ahead = (want - now.getDay() + 7) % 7;
    if (day[1] && ahead === 0) ahead = 7;
    return isoDate(addDays(now, ahead));
  }
  return null;
}

/** "Sat 6 PM", "Today 6:30 PM", "Dec 12" (whole day). */
export function whenLabel(ms: number, allDay: boolean, now: Date = new Date()): string {
  const date = new Date(ms);
  const days = Math.round((new Date(date).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  const day =
    days === 0
      ? 'Today'
      : days === 1
        ? 'Tomorrow'
        : days > 1 && days < 7
          ? date.toLocaleDateString('en-US', { weekday: 'short' })
          : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if (allDay) return day;
  const time = date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: date.getMinutes() ? '2-digit' : undefined,
  });
  return `${day} ${time}`;
}

const EVENTS =
  'dinner|lunch|breakfast|brunch|party|birthday|bbq|barbecue|cookout|appointment|appt|dentist|doctor|vet|meeting|practice|game|recital|concert|movie|movies|church|class|lesson|playdate|sleepover|haircut|checkup|check-up|interview|shower|wedding|reunion|picnic|date night|date';

/** A calendar title from a message: "Mom invited us for dinner Saturday at
 * 6" → "Dinner at Mom's"; otherwise the event word, or the message itself. */
export function eventTitle(text: string, skip?: { start: number; end: number }): string {
  const body = text.replace(EMOJI, ' ').replace(/\s+/g, ' ').trim();
  const invited = new RegExp(`^(?:so\\s+|also\\s+)?([A-Z][\\w']*(?: [A-Z][\\w']*)?) (?:invited|asked) us (?:over )?(?:to|for) (?:a |an |the )?(${EVENTS})\\b`, 'i').exec(body);
  if (invited) {
    const who = invited[1];
    const host = /s$/i.test(who) ? `${who}'` : `${who}'s`;
    return `${cap(invited[2])} at ${host}`;
  }
  const word = new RegExp(`\\b(${EVENTS})\\b`, 'i').exec(body);
  if (word) {
    // "Lunch with Grandma", "Dinner at Joe's": the names that follow.
    const rest = body.slice(word.index + word[0].length);
    const who = /^\s+(at|with)\s+((?:[A-Z][\w'.]*\s?){1,3})/.exec(rest);
    const names = who?.[2]
      .trim()
      .split(' ')
      .filter((w) => !/^(today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day)$/i.test(w));
    if (who && names?.length) return `${cap(word[1])} ${who[1]} ${names.join(' ')}`;
    return cap(word[1]);
  }
  // The message, without the date words, trimmed.
  let plain = skip ? (text.slice(0, skip.start) + text.slice(skip.end)) : text;
  plain = plain.replace(EMOJI, ' ').replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim().replace(NOISE, '');
  if (plain.length > 60) plain = `${plain.slice(0, 59).replace(/\s+\S*$/, '')}…`;
  return cap(plain || text.trim().slice(0, 60));
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

// Dates the model gives at least to the day; "this month" isn't an event.
const FINE = new Set(['day', 'hour', 'minute', 'second']);

/** A calendar event from the message's first usable date, if any. */
export function eventFrom(
  text: string,
  entities: Entity[],
  now: Date = new Date(),
): Extract<Suggestion, { kind: 'calendar' }> | null {
  const when = entities.find(
    (e) => e.type === 'datetime' && e.datetime_ms != null && FINE.has(e.granularity ?? ''),
  );
  if (!when || when.datetime_ms == null) return null;
  // Already over (yesterday or before): nothing to add.
  if (when.datetime_ms < new Date(now).setHours(0, 0, 0, 0)) return null;
  const allDay = when.granularity === 'day';
  let begin = when.datetime_ms;
  let end = begin + 3_600_000;
  if (allDay) {
    // Android's calendar wants all-day events at UTC midnight (CalendarContract).
    const day = new Date(begin);
    begin = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
    end = begin + 86_400_000;
  }
  const place = entities.find((e) => e.type === 'address');
  return {
    kind: 'calendar',
    label: `Add to calendar · ${whenLabel(when.datetime_ms, allDay, now)}`,
    title: eventTitle(text, when),
    begin,
    end,
    allDay,
    location: place?.text ?? null,
  };
}

/** The chips under a message: at most two, calendar before task before map.
 * `calendar`: this phone can add to a calendar (Android). */
export function suggestions(
  text: string,
  entities: Entity[],
  options: { calendar: boolean; now?: Date } = { calendar: true },
): Suggestion[] {
  const now = options.now ?? new Date();
  const out: Suggestion[] = [];
  const task = taskFrom(text, now);
  const event = options.calendar ? eventFrom(text, entities, now) : null;
  // A day without a time ("10 miles Saturday?") is an event only if the
  // message names one; "grab milk tomorrow" is when a task is due.
  const dayOnly = event?.allDay && (task || !new RegExp(`\\b(${EVENTS})\\b`, 'i').test(text));
  if (event && !dayOnly) out.push(event);
  if (task) {
    const date = entities.find((e) => e.type === 'datetime' && e.datetime_ms != null && FINE.has(e.granularity ?? ''));
    const due = date?.datetime_ms != null ? isoDate(new Date(date.datetime_ms)) : task.due;
    out.push({ kind: 'task', label: 'Add task', title: task.title, due });
  }
  const place = entities.find((e) => e.type === 'address');
  if (place) out.push({ kind: 'map', label: 'Map', address: place.text });
  return out.slice(0, 2);
}

/** Worth asking the model about: it needs a number or a date-ish word to
 * find a date or an address, so skip "ok love you". */
export function worthExtracting(text: string): boolean {
  return (
    text.length >= 6 &&
    /\d|\b(today|tonight|tomorrow|morning|afternoon|evening|noon|midnight|weekend|week|month|(mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/i.test(text)
  );
}
