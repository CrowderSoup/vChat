// The window's only way out: Tauri commands (src-tauri/src/lib.rs). Outside
// Tauri (`npm run dev` in a browser) a small fake backend stands in, so the
// screens can be worked on without a phone or a server.

export type User = { handle: string; display_name: string };
export type Device = { id: string; name: string; platform: string };
export type Status =
  | { state: 'signed_out' }
  | { state: 'signed_in'; user: User; device: Device; server: string };
export type SignInStarted = { user_code: string; link: string; expires_in: number };
export type PushStatus = { supported: boolean; granted: boolean; registered: boolean };
export type SignInResult =
  | { result: 'signed_in'; user: User }
  | { result: 'denied' }
  | { result: 'expired' }
  | { result: 'cancelled' };
export type Chat = { id: string; kind: string; peer_handle: string | null; title: string | null };
export type Message = {
  id: string;
  chat: string;
  sender_handle: string;
  body: string;
  kind: string;
  sent_at: number;
  outgoing: boolean;
  state: 'pending' | 'sent' | 'failed';
};
export type ChatSummary = { chat: Chat; last: Message | null; unread: number };

type Commands = {
  status: [Record<string, never>, Status];
  refresh: [Record<string, never>, Status];
  sign_in_start: [{ name: string }, SignInStarted];
  sign_in_wait: [Record<string, never>, SignInResult];
  sign_in_cancel: [Record<string, never>, null];
  open_link: [{ url: string }, null];
  sign_out: [Record<string, never>, Status];
  push_status: [Record<string, never>, PushStatus];
  push_enable: [Record<string, never>, PushStatus];
  push_test: [{ delay: number }, { scheduled_in: number; push: boolean }];
  chats: [Record<string, never>, ChatSummary[]];
  messages: [{ chat: string }, Message[]];
  start_dm: [{ handle: string }, Chat];
  send: [{ chat: string; text: string }, Message];
  retry: [{ message: string }, null];
  sync_now: [Record<string, never>, null];
  set_live: [{ on: boolean }, null];
  take_open_chat: [Record<string, never>, string | null];
};

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export async function call<K extends keyof Commands>(
  name: K,
  args: Commands[K][0] = {} as Commands[K][0],
): Promise<Commands[K][1]> {
  if (inTauri) {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke(name, args);
  }
  return fake(name, args) as Promise<Commands[K][1]>;
}

/** Called whenever chats or messages may have changed (a sync, a send). */
export async function onChanged(callback: () => void): Promise<() => void> {
  if (inTauri) {
    const { listen } = await import('@tauri-apps/api/event');
    return listen('vchat-changed', () => callback());
  }
  fakeListeners.add(callback);
  return () => fakeListeners.delete(callback);
}

/** The name a chat goes by: their display name, else their handle. */
export function chatName(chat: Chat): string {
  return chat.title || (chat.peer_handle ? `@${chat.peer_handle}` : 'Chat');
}

/** "4:52 PM" today, "Mon" this week, "Nov 30" before that. */
export function when(ms: number, now: Date = new Date()): string {
  const date = new Date(ms);
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = (now.getTime() - ms) / 86_400_000;
  if (days < 6) return date.toLocaleDateString([], { weekday: 'short' });
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** A name for this device the person will recognise on the approval page:
 * the phone's model from the WebView's user agent ("Pixel 8"). */
export function deviceName(ua: string = navigator.userAgent): string {
  const android = /Android [^;)]+;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/.exec(ua);
  if (android && android[1] && android[1] !== 'K') return android[1].trim().slice(0, 80);
  if (/Android/.test(ua)) return 'Android phone';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux computer';
  return 'Phone';
}

// --- the browser stand-in -------------------------------------------------

let fakeSignedIn = false;
let fakeGranted = false;
let fakeCancelled = false;
const fakeListeners = new Set<() => void>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fakeChat: Chat = { id: 'chat-avery', kind: 'dm', peer_handle: 'AveryQuinn', title: 'Avery' };
const minute = 60_000;
const fakeMessages: Message[] = [
  ['AveryQuinn', 'Are we still doing tacos tonight?', 6, false],
  ['aaron', "Yes! I'll grab tortillas on the way home", 5, true],
  ['AveryQuinn', 'Perfect. Also 10 miles Saturday?', 3, false],
].map(([sender, body, ago, outgoing], i) => ({
  id: `m${i}`,
  chat: fakeChat.id,
  sender_handle: sender as string,
  body: body as string,
  kind: 'text',
  sent_at: Date.now() - (ago as number) * minute,
  outgoing: outgoing as boolean,
  state: 'sent',
}));
let fakeUnread = 1;

async function fake(name: keyof Commands, args: unknown): Promise<unknown> {
  const user = { handle: 'aaron', display_name: 'Aaron' };
  const device = { id: 'demo', name: 'Pixel 8', platform: 'android' };
  const signedIn = (): Status => ({ state: 'signed_in', user, device, server: 'https://vchat.crowdersoup.com' });
  const a = args as Record<string, string>;
  switch (name) {
    case 'status':
    case 'refresh':
      return fakeSignedIn ? signedIn() : { state: 'signed_out' };
    case 'sign_in_start':
      fakeCancelled = false;
      return { user_code: 'KXQF-7M2P', link: 'https://vchat.crowdersoup.com/link?code=KXQF-7M2P', expires_in: 600 };
    case 'sign_in_wait':
      await sleep(3000);
      if (fakeCancelled) return { result: 'cancelled' };
      fakeSignedIn = true;
      return { result: 'signed_in', user };
    case 'sign_in_cancel':
      fakeCancelled = true;
      return null;
    case 'sign_out':
      fakeSignedIn = false;
      return { state: 'signed_out' };
    case 'push_status':
      return { supported: true, granted: fakeGranted, registered: fakeGranted };
    case 'push_enable':
      fakeGranted = true;
      return { supported: true, granted: true, registered: true };
    case 'push_test':
      return { scheduled_in: 15, push: true };
    case 'chats':
      return [{ chat: fakeChat, last: fakeMessages[fakeMessages.length - 1], unread: fakeUnread }];
    case 'messages':
      fakeUnread = 0;
      return fakeMessages.filter((m) => m.chat === a.chat);
    case 'start_dm':
      return fakeChat;
    case 'send': {
      const message: Message = {
        id: `m${fakeMessages.length}`,
        chat: a.chat,
        sender_handle: 'aaron',
        body: a.text,
        kind: 'text',
        sent_at: Date.now(),
        outgoing: true,
        state: 'pending',
      };
      fakeMessages.push(message);
      setTimeout(() => {
        message.state = 'sent';
        fakeListeners.forEach((l) => l());
      }, 1200);
      return message;
    }
    default:
      return null;
  }
}
