/// <reference lib="webworker" />
// vChat in a browser, off the page: the Rust core, the network, the device
// token and the keys all live in this worker. The page only sends commands
// (the phone app's, app/src-tauri/src/lib.rs) and gets chats back.
import init, { Device as Core, new_signing_key, use_disk } from 'vchat-web-core';
import type { Status } from '../lib/backend.ts';
import type { FromWorker, ToWorker } from './index.ts';
import { sseParser } from './sse.ts';
import { clear, deleteFiles, fromBase64, load, save, touch, type Session } from './vault.ts';

const SERVER = (import.meta.env.VITE_VCHAT_SERVER ?? 'https://vchat.crowdersoup.com').replace(/\/$/, '');
const SIGNED_OUT = 'This browser was signed out.';
const LOCK = 'vchat';

let session: Session | null = null;
let core: Core | null = null;
let elsewhere = false;
/** Chats are kept on this computer (else: in memory, gone with the tab). */
let remembered = false;
let release: (() => void) | null = null;
let signingIn: { code: string; interval: number; deadline: number; remember: boolean } | null = null;
let live: AbortController | null = null;

const post = (message: FromWorker) => self.postMessage(message);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emitChanged = () => post({ event: 'changed' });

// --- one tab at a time --------------------------------------------------------
// The storage takes one worker, and two syncing the same MLS state would
// break it. The tab with the lock has it; "Use here" asks for it.

const channel = new BroadcastChannel('vchat');
channel.onmessage = ({ data }) => {
  if (data !== 'take' || !release) return;
  post({ event: 'taken' });
  // Closing lets go of everything at once: the lock and the open files.
  self.close();
};

function acquire(wait: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    // Not at once: on a reload, the page before may still be letting go.
    const signal = wait ? undefined : AbortSignal.timeout(2500);
    navigator.locks
      .request(LOCK, { signal }, () => {
        resolve(true);
        return new Promise<void>((r) => (release = r));
      })
      .catch(() => resolve(false));
  });
}

async function openDisk(key: Uint8Array) {
  for (let tries = 0; ; tries++) {
    try {
      return await use_disk(key);
    } catch (e) {
      // The tab that had it may still be letting go of the files.
      if (tries >= 20) throw e;
      await sleep(150);
    }
  }
}

/** `ask`: only if no other tab has vChat. `take`: from the one that does.
 * `wait`: after this tab's last worker, which may still be going. */
async function boot(how: 'ask' | 'take' | 'wait') {
  await init();
  if (how === 'take') channel.postMessage('take');
  if (!(await acquire(how !== 'ask'))) {
    elsewhere = true;
    return;
  }
  session = await load().catch(() => null);
  if (session) {
    remembered = true;
    await openDisk(session.storageKey);
  } else {
    // Whatever's left of an earlier session can't be read any more.
    await clear().catch(() => {});
    await deleteFiles();
  }
}

function status(): Status {
  if (elsewhere) return { state: 'elsewhere' };
  if (!session) return { state: 'signed_out' };
  return { state: 'signed_in', user: session.user, device: session.device, server: session.server, remembered };
}

/** The signed-in device's core, opened the first time it's needed (the
 * very first time that needs the server: it registers its keys). */
function device(): Core {
  if (!session) throw new Error(SIGNED_OUT);
  core ??= new Core(session.server, session.token, session.signingKey);
  return core;
}

function run<T>(command: string, args: unknown = {}): T {
  return JSON.parse(device().call(command, JSON.stringify(args ?? {})));
}

/** Signed out, here or from another device: keys first, then the page starts
 * a new worker, which deletes the files this one still has open. */
async function forget() {
  live?.abort();
  session = null;
  await clear().catch(() => {});
  setTimeout(() => post({ event: 'restart' }));
}

// --- the server, without the core -----------------------------------------------

async function api(path: string, body?: unknown, token?: string, signal?: AbortSignal): Promise<Response> {
  return fetch(SERVER + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit',
    signal: signal ?? AbortSignal.timeout(30_000),
  });
}

async function refresh(): Promise<Status> {
  if (session) {
    const response = await api('/api/me', undefined, session.token).catch(() => null);
    if (response?.status === 401) await forget();
  }
  return status();
}

async function signInStart(name: string, remember: boolean) {
  let started;
  try {
    const response = await api('/api/login/start', { name, platform: 'web', remember });
    if (!response.ok) throw new Error();
    started = await response.json();
  } catch {
    throw new Error("Couldn't reach vChat. Check your connection and try again.");
  }
  signingIn = {
    code: started.device_code,
    interval: Math.max(1, started.interval) * 1000,
    deadline: Date.now() + started.expires_in * 1000,
    remember,
  };
  return { user_code: started.user_code, link: started.verification_uri_complete, expires_in: started.expires_in };
}

async function signInWait() {
  for (;;) {
    const mine = signingIn;
    if (!mine) return { result: 'cancelled' };
    if (Date.now() >= mine.deadline) {
      signingIn = null;
      return { result: 'expired' };
    }
    await sleep(mine.interval);
    if (signingIn !== mine) return { result: 'cancelled' };
    const poll = await api('/api/login/poll', { device_code: mine.code })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null); // offline for a moment: keep waiting
    if (!poll || poll.status === 'pending') continue;
    signingIn = null;
    if (poll.status !== 'approved') return { result: poll.status === 'denied' ? 'denied' : 'expired' };
    const fresh: Session = {
      server: SERVER,
      token: poll.token,
      user: poll.user,
      device: poll.device,
      signingKey: new_signing_key(),
      storageKey: crypto.getRandomValues(new Uint8Array(32)),
    };
    if (mine.remember) {
      try {
        await deleteFiles();
        await use_disk(fresh.storageKey);
        await save(fresh);
        remembered = true;
      } catch (e) {
        // A private window, or storage turned off: this tab only, then.
        console.warn('vChat: nothing can be kept in this browser', e);
        await clear().catch(() => {});
      }
    }
    // Nothing on disk to share: other tabs are free to sign in themselves.
    if (!remembered) release?.();
    if (!remembered) release = null;
    session = fresh;
    syncSoon();
    return { result: 'signed_in', user: fresh.user };
  }
}

async function signOut(): Promise<Status> {
  const token = session?.token;
  if (token) await api('/api/devices/current/sign-out', {}, token).catch(() => {});
  await forget();
  return status();
}

// --- syncing --------------------------------------------------------------------

let syncQueued = false;
let touched = Date.now();
function syncSoon() {
  if (syncQueued) return;
  syncQueued = true;
  // After whatever the page is waiting for: a sync holds up the worker.
  setTimeout(async () => {
    syncQueued = false;
    if (!session) return;
    try {
      const { notices } = run<{ notices: { chat: string; from: string }[] }>('sync');
      emitChanged();
      if (notices.length) post({ event: 'notices', notices });
    } catch (e) {
      await failed(e);
    }
    if (remembered && Date.now() - touched > 3_600_000) {
      touched = Date.now();
      touch().catch(() => {});
    }
  });
}

/** Send the outbox once the page has its answer. */
function flushSoon() {
  setTimeout(async () => {
    try {
      run('flush');
      emitChanged();
    } catch (e) {
      await failed(e);
    }
  });
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** What an error means for the whole tab: signed out, or the core crashed
 * (its state is gone; a new worker opens it again from disk). */
async function failed(e: unknown) {
  if (messageOf(e) === SIGNED_OUT) {
    if (session) await forget();
    emitChanged();
  } else if (e instanceof WebAssembly.RuntimeError) {
    console.error(e);
    post({ event: 'restart' });
  }
}

/** The live connection: `wake` (something to sync), `delivered`, `typing`. */
async function listen(stop: AbortController) {
  let backoff = 1000;
  syncSoon();
  while (!stop.signal.aborted && session) {
    try {
      const response = await api('/api/events', undefined, session.token, stop.signal);
      if (response.status === 401) return void (await failed(new Error(SIGNED_OUT)));
      if (response.ok && response.body) {
        backoff = 1000;
        const parse = sseParser();
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || stop.signal.aborted) break;
          for (const { event, data } of parse(value)) heard(event, data);
        }
      }
    } catch {
      // Offline, or the connection dropped: again in a moment.
    }
    if (stop.signal.aborted) return;
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 8000);
  }
}

function heard(event: string, data: string) {
  if (event === 'wake') return syncSoon();
  try {
    const { group_id, ids, handle } = JSON.parse(data);
    if (event === 'typing') post({ event: 'typing', typing: { chat: group_id, handle } });
    else if (event === 'delivered' && run<unknown[]>('delivered', { chat: group_id, ids }).length) emitChanged();
  } catch (e) {
    void failed(e);
  }
}

function setLive(on: boolean) {
  live?.abort();
  live = null;
  if (on && session) {
    live = new AbortController();
    void listen(live);
  }
}

// --- photos: the bytes travel without holding up the core -----------------------

type Upload = { chat: string; jpeg: string; width: number; height: number; preview: string; mime?: string };

async function uploadPhoto(a: Upload): Promise<string> {
  const id = device().photo_seal(a.chat, fromBase64(a.jpeg), a.mime, a.width, a.height, fromBase64(a.preview));
  let ok = false;
  try {
    const response = await fetch(device().photo_put_url(id)!, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: device().photo_ciphertext(id)!,
      credentials: 'omit',
      signal: AbortSignal.timeout(120_000),
    });
    ok = response.ok;
  } catch {
    // Said below.
  }
  const staged = device().photo_uploaded(id, ok);
  if (!staged) throw new Error("Couldn't upload the photo. Check your connection and try again.");
  return staged;
}

async function photo(message: string, index = 0): Promise<string> {
  const url = device().photo_url(message, index);
  if (url) {
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error('The photo is gone.');
    device().photo_downloaded(message, index, new Uint8Array(await response.arrayBuffer()));
  }
  return device().photo(message, index);
}

// --- commands --------------------------------------------------------------------

// Change what everyone here sees: the page reloads.
const TELLS = new Set(['invite', 'leave_chat', 'rename', 'retry']);

async function command(name: string, args: any): Promise<unknown> {
  switch (name) {
    case 'boot':
      return boot(args.how);
    case 'status':
      return status();
    case 'refresh':
      return refresh();
    case 'sign_in_start':
      return signInStart(args.name, args.remember !== false);
    case 'sign_in_wait':
      return signInWait();
    case 'sign_in_cancel':
      signingIn = null;
      return null;
    case 'sign_out':
      return signOut();
    case 'sync_now':
      syncSoon();
      return null;
    case 'set_live':
      setLive(args.on);
      return null;
    case 'typing':
      if (session) await api('/api/typing', { group_id: args.chat }, session.token).catch(() => {});
      return null;
    case 'upload_photo':
      return uploadPhoto(args);
    case 'photo':
      return photo(args.message, args.index);
    default: {
      const result = run(name, args);
      if (name === 'send' || name === 'send_photos' || name === 'react') flushSoon();
      if (TELLS.has(name)) emitChanged();
      return result;
    }
  }
}

self.onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  try {
    post({ id: data.id, result: await command(data.name, data.args ?? {}) });
  } catch (e) {
    post({ id: data.id, error: messageOf(e) });
    await failed(e);
  }
};
