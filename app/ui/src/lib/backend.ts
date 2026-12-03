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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fake(name: keyof Commands, _args: unknown): Promise<unknown> {
  const user = { handle: 'aaron', display_name: 'Aaron' };
  const device = { id: 'demo', name: 'Pixel 8', platform: 'android' };
  const signedIn = (): Status => ({ state: 'signed_in', user, device, server: 'https://vchat.crowdersoup.com' });
  switch (name) {
    case 'status':
    case 'refresh':
      return fakeSignedIn ? signedIn() : { state: 'signed_out' };
    case 'sign_in_start':
      fakeCancelled = false;
      return { user_code: 'KXQF-7M2P', link: 'https://vchat.crowdersoup.com/link?code=KXQF-7M2P', expires_in: 600 };
    case 'sign_in_wait':
      await sleep(4000);
      if (fakeCancelled) return { result: 'cancelled' };
      fakeSignedIn = true;
      return { result: 'signed_in', user };
    case 'sign_in_cancel':
      fakeCancelled = true;
      return null;
    case 'open_link':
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
  }
}
