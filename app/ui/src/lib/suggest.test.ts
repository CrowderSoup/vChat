import { describe, expect, it } from 'vitest';
import { dueFrom, eventTitle, suggestions, taskFrom, whenLabel, worthExtracting, type Entity } from './suggest';

// Tuesday 8 December 2026, 2 PM (local time, like the phone).
const now = new Date(2026, 11, 8, 14, 0);
const sat6 = new Date(2026, 11, 12, 18, 0).getTime();

describe('taskFrom', () => {
  it('cleans a request into a title, due today on the way home', () => {
    expect(taskFrom('Also can you grab dog food on the way home?', now)).toEqual({
      title: 'Grab dog food',
      due: '2026-12-08',
    });
  });

  it('reads reminders and asks', () => {
    expect(taskFrom('Remind me to renew the car registration this week', now)?.title).toBe(
      'Renew the car registration',
    );
    expect(taskFrom("Don't forget to call the vet tomorrow please!", now)).toEqual({
      title: 'Call the vet',
      due: '2026-12-09',
    });
    expect(taskFrom('Treadmill, 3 miles. Then can you start the rice when you get home? 🍚', now)).toEqual({
      title: 'Start the rice',
      due: '2026-12-08',
    });
    expect(taskFrom('I need you to sign the permission slip', now)?.title).toBe('Sign the permission slip');
    expect(taskFrom('could you please pick up the dry cleaning pls', now)?.title).toBe('Pick up the dry cleaning');
    expect(taskFrom('Pick up milk on Friday', now)).toEqual({ title: 'Pick up milk', due: '2026-12-11' });
    expect(taskFrom('we need to buy more coffee', now)?.title).toBe('Buy more coffee');
    expect(taskFrom("We're out of eggs", now)?.title).toBe('Buy eggs');
    expect(taskFrom('We are out of coffee', now)?.title).toBe('Buy coffee');
    expect(taskFrom('Book the dentist for Ellie', now)?.title).toBe('Book the dentist for Ellie');
    expect(taskFrom("Don't forget to call the vet", now)?.title).toBe('Call the vet');
    expect(taskFrom('we need milk and bread', now)?.title).toBe('Buy milk and bread');
  });

  it("leaves chat that isn't a task alone", () => {
    for (const text of [
      'Can you believe it?',
      'Thank you!! Love you',
      'How far are you going today?',
      'Get home safe',
      'Take care',
      'ok',
      'Mom invited us for dinner Saturday at 6',
      // "we need …" that isn't shopping
      'We need more time',
      "We're out of time",
      'We need help',
      'We need a vacation',
      'we need it by friday',
      // "need you to" / "remember to" without an errand
      'I need you to know I love you',
      'I always remember to lock up',
      'Remember to breathe lol',
      // sayings
      'Will you get home safe?',
      'Could you make it to dinner Sunday?',
      'Please take care of yourself',
      'Would you get a load of this guy',
      'get some rest',
      'Please get some rest',
      'Can you tell me what time it is?',
      'Could you help me out',
      // errand verbs as nouns
      'Book club is Tuesday',
      'Return of the Jedi is on tonight',
    ]) {
      expect(taskFrom(text, now), text).toBeNull();
    }
  });
});

describe('dueFrom', () => {
  it('turns day words into dates', () => {
    expect(dueFrom('tonight', now)).toBe('2026-12-08');
    expect(dueFrom('tomorrow', now)).toBe('2026-12-09');
    expect(dueFrom('on Saturday', now)).toBe('2026-12-12');
    expect(dueFrom('Tuesday', now)).toBe('2026-12-08');
    expect(dueFrom('next Tuesday', now)).toBe('2026-12-15');
    expect(dueFrom('sometime', now)).toBeNull();
  });
});

describe('calendar', () => {
  it('labels when', () => {
    expect(whenLabel(sat6, false, now)).toBe('Sat 6 PM');
    expect(whenLabel(new Date(2026, 11, 8, 18, 30).getTime(), false, now)).toBe('Today 6:30 PM');
    expect(whenLabel(new Date(2026, 11, 9, 9).getTime(), false, now)).toBe('Tomorrow 9 AM');
    expect(whenLabel(new Date(2026, 11, 24).getTime(), true, now)).toBe('Dec 24');
  });

  it('titles the event', () => {
    expect(eventTitle('Mom invited us for dinner Saturday at 6')).toBe("Dinner at Mom's");
    expect(eventTitle('Dentist Thursday at 3 for Ellie')).toBe('Dentist');
    expect(eventTitle('Lunch with Grandma Sunday?')).toBe('Lunch with Grandma');
    const text = 'Soccer pictures are Saturday at 10';
    expect(eventTitle(text, { start: 20, end: 34 })).toBe('Soccer pictures are');
  });
});

describe('suggestions', () => {
  const dinner: Entity[] = [
    { type: 'datetime', start: 26, end: 39, text: 'Saturday at 6', datetime_ms: sat6, granularity: 'hour' },
  ];

  it('offers the calendar for a date', () => {
    expect(suggestions('Mom invited us for dinner Saturday at 6', dinner, { calendar: true, now })).toEqual([
      {
        kind: 'calendar',
        label: 'Add to calendar · Sat 6 PM',
        title: "Dinner at Mom's",
        begin: sat6,
        end: sat6 + 3_600_000,
        allDay: false,
        location: null,
      },
    ]);
  });

  it('hides the calendar where there is none', () => {
    expect(suggestions('Mom invited us for dinner Saturday at 6', dinner, { calendar: false, now })).toEqual([]);
  });

  it('offers a task', () => {
    expect(suggestions('Also can you grab dog food on the way home?', [], { calendar: true, now })).toEqual([
      { kind: 'task', label: 'Add task', title: 'Grab dog food', due: '2026-12-08' },
    ]);
  });

  it('offers the map for an address', () => {
    const text = 'Vet moved to 2140 Oak St, same time';
    const found: Entity[] = [{ type: 'address', start: 13, end: 24, text: '2140 Oak St' }];
    expect(suggestions(text, found, { calendar: true, now })).toEqual([
      { kind: 'map', label: 'Map', address: '2140 Oak St' },
    ]);
  });

  it('keeps two, calendar before task before map', () => {
    const text = 'Can you book the vet at 2140 Oak St Saturday at 6?';
    const found: Entity[] = [
      { type: 'address', start: 24, end: 35, text: '2140 Oak St' },
      { type: 'datetime', start: 36, end: 49, text: 'Saturday at 6', datetime_ms: sat6, granularity: 'hour' },
    ];
    const kinds = suggestions(text, found, { calendar: true, now }).map((s) => s.kind);
    expect(kinds).toEqual(['calendar', 'task']);
    const [event, task] = suggestions(text, found, { calendar: true, now });
    expect(event.kind === 'calendar' && event.location).toBe('2140 Oak St');
    expect(task.kind === 'task' && task.due).toBe('2026-12-12');
  });

  it("uses a task's date as its due date, not an event", () => {
    const text = 'Can you grab milk tomorrow';
    const found: Entity[] = [
      { type: 'datetime', start: 18, end: 26, text: 'tomorrow', datetime_ms: new Date(2026, 11, 9).getTime(), granularity: 'day' },
    ];
    expect(suggestions(text, found, { calendar: true, now })).toEqual([
      { kind: 'task', label: 'Add task', title: 'Grab milk', due: '2026-12-09' },
    ]);
  });

  it('offers a whole day only for a named event', () => {
    const saturday: Entity[] = [
      { type: 'datetime', start: 0, end: 8, text: 'Saturday', datetime_ms: new Date(2026, 11, 12).getTime(), granularity: 'day' },
    ];
    expect(suggestions('Perfect. Also 10 miles Saturday?', saturday, { calendar: true, now })).toEqual([]);
    expect(suggestions('Birthday party Saturday!', saturday, { calendar: true, now })[0]).toMatchObject({
      kind: 'calendar',
      label: 'Add to calendar · Sat',
      title: 'Birthday',
      allDay: true,
      // UTC midnight to UTC midnight, as CalendarContract wants for all-day.
      begin: Date.UTC(2026, 11, 12),
      end: Date.UTC(2026, 11, 13),
    });
  });

  it('skips dates that are past or vague', () => {
    const past: Entity[] = [
      { type: 'datetime', start: 0, end: 9, text: 'yesterday', datetime_ms: new Date(2026, 11, 7, 9).getTime(), granularity: 'hour' },
      { type: 'datetime', start: 0, end: 9, text: 'next month', datetime_ms: new Date(2027, 0, 1).getTime(), granularity: 'month' },
    ];
    expect(suggestions('whatever', past, { calendar: true, now })).toEqual([]);
  });
});

describe('worthExtracting', () => {
  it('skips messages with nothing date- or address-like', () => {
    expect(worthExtracting('Thank you!! Love you')).toBe(false);
    expect(worthExtracting('Vet moved to 2140 Oak St')).toBe(true);
    expect(worthExtracting('Dinner Saturday?')).toBe(true);
    expect(worthExtracting('Dinner on December 24')).toBe(true);
    expect(worthExtracting('Going to the market, need anything?')).toBe(false);
    expect(worthExtracting('Decided on the blue one')).toBe(false);
  });
});
