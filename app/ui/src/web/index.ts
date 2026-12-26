// The page's side of vChat in a browser (build with VCHAT_WEB=1): passes
// commands to the worker, and does the few things only a page can.
import type { Typing } from '../lib/backend.ts';

export type ToWorker = { id: number; name: string; args?: unknown };
export type FromWorker =
  | { id: number; result: unknown }
  | { id: number; error: string }
  | { event: 'changed' | 'taken' | 'restart' }
  | { event: 'typing'; typing: Typing }
  | { event: 'notices'; notices: { chat: string; from: string }[] };

export type WebBackend = {
  call(name: string, args: unknown): Promise<unknown>;
  onChanged(callback: () => void): () => void;
  onTyping(callback: (typing: Typing) => void): () => void;
  /** Another tab took over, or this one took it back. */
  onTaken(callback: () => void): () => void;
  /** Called with whether the browser offers to install vChat as an app
   * (Chrome and Edge do; Safari and Firefox have it in their own menus). */
  onInstallable(callback: (can: boolean) => void): () => void;
  /** Ask to install it. */
  install(): Promise<void>;
  /** The unread count on the installed app's icon. */
  badge(count: number): void;
  /** Take vChat over from the other tab. */
  useHere(): Promise<void>;
};

const changed = new Set<() => void>();
const typing = new Set<(t: Typing) => void>();
const takenAway = new Set<() => void>();
function subscribe<T>(set: Set<T>, callback: T) {
  set.add(callback);
  return () => void set.delete(callback);
}

// Chrome's install offer, kept until the button in You is pressed.
type InstallOffer = Event & { prompt(): Promise<unknown> };
let offer: InstallOffer | null = null;
const installable = new Set<(can: boolean) => void>();
function offered(event: InstallOffer | null) {
  offer = event;
  installable.forEach((f) => f(!!offer));
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    offered(e as InstallOffer);
  });
  window.addEventListener('appinstalled', () => offered(null));
}

let worker: Worker;
let ready: Promise<unknown>;
let taken = false;
let lastId = 0;
let liveOn = false;
let openChat: string | null = null;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>();

function ask(name: string, args?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++lastId;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, name, args } satisfies ToWorker);
  });
}

// Only read, so safe to ask the new worker again after a restart. The page
// learns from these that it's signed out, so they mustn't just fail.
const READS = new Set(['status', 'refresh', 'chats', 'spaces', 'messages', 'link_status', 'own_devices', 'set_live']);

async function askAgain(name: string, args?: unknown): Promise<unknown> {
  for (let tries = 0; ; tries++) {
    try {
      await ready;
      return await ask(name, args);
    } catch (e) {
      if (tries >= 2 || !READS.has(name) || !(e as { restarted?: boolean })?.restarted) throw e;
    }
  }
}

function start(how: 'ask' | 'take' | 'wait' = 'ask') {
  worker?.terminate();
  for (const { reject } of waiting.values()) reject({ message: 'vChat restarted. Try that again.', restarted: true });
  waiting.clear();
  taken = false;
  const mine = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'vchat' });
  worker = mine;
  mine.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (worker === mine) heard(data);
  };
  mine.onerror = (e) => {
    console.error(e);
    for (const { reject } of waiting.values()) reject({ message: "vChat couldn't start in this browser." });
    waiting.clear();
  };
  ready = ask('boot', { how });
  ready.catch(() => {}); // each call says so
}

function heard(data: FromWorker) {
  if ('id' in data) {
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if ('error' in data) call?.reject({ message: data.error });
    else call?.resolve(data.result);
    return;
  }
  switch (data.event) {
    case 'changed':
      return changed.forEach((f) => f());
    case 'typing':
      return typing.forEach((f) => f(data.typing));
    case 'taken':
      taken = true;
      for (const { reject } of waiting.values()) reject({ message: 'vChat is open in another tab.' });
      waiting.clear();
      return takenAway.forEach((f) => f());
    case 'restart':
      start('wait');
      if (liveOn) web.call('set_live', { on: true }).catch(() => {});
      return changed.forEach((f) => f());
    case 'notices':
      return notify(data.notices);
  }
}

/** New messages while vChat isn't in front. Who, never what: this may be a
 * screen other people can see. */
function notify(notices: { chat: string; from: string }[]) {
  if (document.hasFocus() || !('Notification' in window) || Notification.permission !== 'granted') return;
  for (const { chat, from } of new Map(notices.map((n) => [n.chat, n])).values()) {
    const notification = new Notification('vChat', { body: `New message from ${from}`, tag: chat, icon: '/icon.png' });
    notification.onclick = () => {
      window.focus();
      openChat = chat;
      notification.close();
      // The page looks for a chat to open when it comes to the front.
      document.dispatchEvent(new Event('visibilitychange'));
    };
  }
}

function pushStatus() {
  const supported = 'Notification' in window;
  const granted = supported && Notification.permission === 'granted';
  return { supported, granted, registered: granted };
}

function openTab(url: string) {
  if (!/^https?:\/\//i.test(url)) throw { message: 'Only web links open' };
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function download(args: { message: string; index?: number }) {
  const url = (await web.call('photo', args)) as string;
  const link = document.createElement('a');
  link.href = url;
  link.download = `vchat-${args.message.slice(0, 8)}-${(args.index ?? 0) + 1}.${/^data:image\/(\w+)/.exec(url)?.[1].replace('jpeg', 'jpg') ?? 'jpg'}`;
  link.click();
}

export const web: WebBackend = {
  async call(name, args) {
    // Only a page can do these.
    switch (name) {
      case 'platform':
        return 'web';
      case 'font_scale':
        return 1;
      case 'open_web':
      case 'open_link':
        return openTab((args as { url: string }).url);
      case 'push_status':
        return pushStatus();
      case 'push_enable':
        if ('Notification' in window) await Notification.requestPermission();
        return pushStatus();
      case 'save_photo':
        return download(args as { message: string; index?: number });
      case 'take_open_chat': {
        const chat = openChat;
        openChat = null;
        return chat;
      }
      // The phone's: sharing, keyboards, shortcuts, suggestions, vTodo. And
      // a browser can't read other sites' pages for link cards.
      case 'take_share':
      case 'drop_share':
      case 'opened_chat':
      case 'link_preview':
        return null;
      case 'take_received':
        return [];
      case 'extract_entities':
        return { entities: [], ready: true };
      case 'vtodo_status':
        return { connected: false, username: null };
      case 'set_live':
        liveOn = (args as { on: boolean }).on;
    }
    if (!worker) start();
    if (taken) {
      if (name === 'status' || name === 'refresh') return { state: 'elsewhere' };
      throw { message: 'vChat is open in another tab.' };
    }
    const result = await askAgain(name, args);
    // So the browser doesn't clear it when space runs low.
    if (name === 'sign_in_wait') navigator.storage?.persist?.().catch(() => {});
    return result;
  },
  onChanged: (callback) => subscribe(changed, callback),
  onTyping: (callback) => subscribe(typing, callback),
  onTaken: (callback) => subscribe(takenAway, callback),
  onInstallable(callback) {
    callback(!!offer);
    return subscribe(installable, callback);
  },
  async install() {
    const mine = offer;
    offered(null); // it can only be asked once; Chrome offers again later
    await mine?.prompt();
  },
  badge(count) {
    // Only an installed app has an icon to put it on.
    (count ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.())?.catch(() => {});
  },
  async useHere() {
    start('take');
    await ready;
    if (liveOn) await web.call('set_live', { on: true });
  },
};
