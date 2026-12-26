// Suggested actions, shared by the chips (ActionChips), the long-press menu
// (ReactionBar) and the sheets (ActionFlow): the "Suggest actions" switch,
// what was found in each message (asked of the phone once, then kept), and
// the Add task flow. All on this device; nothing happens until a tap.
import { call, inBrowser, type Message } from './backend.ts';
import { eventFrom, eventTitle, taskFrom, worthExtracting, type Entity, type Suggestion } from './suggest.ts';

const PREF = 'vchat-suggest-actions';
const CACHE = 'vchat-suggest-v1';
const PLACE = 'vchat-vtodo-place';
// Messages remembered (what was found, chips dismissed); the oldest go first.
const KEEP = 500;

function readPref(): boolean {
  // The browser app has no calendar, maps or vTodo to hand things to.
  if (inBrowser) return false;
  try {
    return localStorage.getItem(PREF) !== 'off';
  } catch {
    return true;
  }
}

/** Device-local settings, and what this device can do. */
export const prefs = $state({ suggest: readPref(), android: false });

export function setSuggest(on: boolean) {
  prefs.suggest = on;
  localStorage.setItem(PREF, on ? 'on' : 'off');
}

let platformAsked = false;
/** Learn the platform once (the calendar is Android-only). */
export function learnPlatform() {
  if (platformAsked) return;
  platformAsked = true;
  call('platform')
    .then((p) => (prefs.android = p === 'android'))
    .catch(() => {});
}

// --- per message: what was found, what was dismissed ------------------------

// Only what the chips use (dates and addresses), and only where they are in
// the message, not their words: the text is the message's, read again.
type Spot = Omit<Entity, 'text'>;
type Kept = { e?: Spot[]; d?: string[] };
const USED = new Set(['datetime', 'address']);

function spots(entities: Entity[]): Spot[] {
  return entities
    .filter((e) => USED.has(e.type))
    .map(({ type, start, end, datetime_ms, granularity }) => ({ type, start, end, datetime_ms, granularity }));
}

function withText(body: string, kept: Spot[]): Entity[] {
  return kept.map((e) => ({ ...e, text: body.slice(e.start, e.end) }));
}
let kept: Record<string, Kept> | null = null;

function cache(): Record<string, Kept> {
  if (!kept) {
    try {
      kept = JSON.parse(localStorage.getItem(CACHE) ?? '{}') ?? {};
    } catch {
      kept = {};
    }
  }
  return kept!;
}

function keep(id: string, change: Kept) {
  const all = cache();
  all[id] = { ...all[id], ...change };
  const ids = Object.keys(all);
  for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete all[old];
  try {
    localStorage.setItem(CACHE, JSON.stringify(all));
  } catch {
    // Full: it's only a cache.
  }
}

/** Signing out deletes the chats; what was found in them goes too. */
export function forgetSuggestions() {
  kept = {};
  localStorage.removeItem(CACHE);
}

export function dismissed(id: string): string[] {
  return cache()[id]?.d ?? [];
}

export function dismiss(id: string, kind: string) {
  keep(id, { d: [...dismissed(id), kind] });
}

const asking = new Map<string, Promise<Entity[]>>();
// One message at a time: opening a long chat shouldn't flood the model.
let line: Promise<unknown> = Promise.resolve();

/** What the phone's model finds in a message: asked once, then remembered.
 * While the model is still downloading nothing is kept, so it's asked again
 * next time the message is shown. */
export function entitiesFor(message: Message): Promise<Entity[]> {
  const known = cache()[message.id]?.e;
  if (known) return Promise.resolve(withText(message.body, known));
  if (!worthExtracting(message.body)) return Promise.resolve([]);
  const pending = asking.get(message.id);
  if (pending) return pending;
  const ask = line
    .then(() => call('extract_entities', { text: message.body, reference_time_ms: message.sent_at }))
    .then((found) => {
      const kept = spots(found.entities);
      if (found.ready) keep(message.id, { e: kept });
      return withText(message.body, kept);
    })
    .catch(() => [] as Entity[])
    .finally(() => asking.delete(message.id));
  line = ask;
  asking.set(message.id, ask);
  return ask;
}

// --- doing them ----------------------------------------------------------------

export type TaskDraft = { title: string; due: string | null; from: string };

/** The Add task flow: Connect vTodo first if needed, then the task sheet. */
export const flow = $state<{ task: TaskDraft | null; connecting: boolean; toast: string }>({
  task: null,
  connecting: false,
  toast: '',
});

export async function startTask(draft: TaskDraft) {
  const status = await call('vtodo_status').catch(() => ({ connected: false, username: null }));
  flow.connecting = !status.connected;
  flow.task = draft;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string) {
  flow.toast = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (flow.toast = ''), 2600);
}

function failed(e: unknown, fallback: string) {
  toast((e as { message?: string })?.message ?? fallback);
}

/** The note on tasks and events: who it came from, never the thread. */
export function fromNote(from: string): string {
  return `From ${from} in vChat`;
}

/** The last place a task went (Inbox of the first workspace, the first time). */
export function lastPlace(): { workspace: number; project: number | null } | null {
  try {
    return JSON.parse(localStorage.getItem(PLACE) ?? 'null');
  } catch {
    return null;
  }
}

export function rememberPlace(workspace: number, project: number | null) {
  localStorage.setItem(PLACE, JSON.stringify({ workspace, project }));
}

export function addToCalendar(event: Extract<Suggestion, { kind: 'calendar' }>, from: string) {
  call('open_calendar', {
    title: event.title,
    begin_ms: event.begin,
    end_ms: event.end,
    all_day: event.allDay,
    location: event.location,
    description: fromNote(from),
  }).catch((e) => failed(e, "Couldn't open the calendar."));
}

export function openMap(address: string) {
  call('open_map', { address }).catch((e) => failed(e, "Couldn't open Maps."));
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Old WebViews: the textarea way.
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast('Copied');
}

export type PressAction = { label: string; icon: string; run: () => void };

/** Long-press (design screen 16): any message is two taps from a task or
 * an event, whether or not anything was found in it. */
export function pressActions(message: Message, from: string): PressAction[] {
  // Even with suggestions off, the menu needs to know about the calendar.
  learnPlatform();
  if (!message.body) return [];
  const text = message.body;
  const actions: PressAction[] = [
    {
      label: 'Add task',
      icon: 'checkbox',
      run: () => {
        const idea = taskFrom(text);
        const plain = text.replace(/\s+/g, ' ').trim();
        startTask({
          title: idea?.title ?? (plain.length > 80 ? `${plain.slice(0, 79)}…` : plain),
          due: idea?.due ?? null,
          from,
        });
      },
    },
  ];
  if (prefs.android)
    actions.push({
      label: 'Add to calendar',
      icon: 'calendar',
      run: async () => {
        const found = await entitiesFor(message);
        const event = eventFrom(text, found);
        if (event) addToCalendar(event, from);
        else
          call('open_calendar', {
            title: eventTitle(text),
            begin_ms: null,
            end_ms: null,
            all_day: false,
            location: found.find((e) => e.type === 'address')?.text ?? null,
            description: fromNote(from),
          }).catch((e) => failed(e, "Couldn't open the calendar."));
      },
    });
  actions.push({ label: 'Copy text', icon: 'copy', run: () => copyText(text) });
  return actions;
}
