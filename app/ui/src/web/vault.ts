// This browser's secrets, kept across visits when "Remember this computer"
// is on: the device token, the signing key and the key its database is
// encrypted with. All sealed (AES-GCM) with a WebCrypto key that can't be
// exported, so copying the browser's files isn't enough to read them. That
// doesn't stop malware, or someone using this browser while it's signed in.
import type { Device, User } from '../lib/backend.ts';

export type Session = {
  server: string;
  token: string;
  user: User;
  device: Device;
  signingKey: Uint8Array;
  storageKey: Uint8Array;
};

type Kept = { wrap: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer; used: number };

/** Unused for this long, it's forgotten here too (the server does the same,
 * WEB_IDLE_HOURS in server/apps/devices/models.py). */
const IDLE_MS = 14 * 24 * 60 * 60 * 1000;
const STORE = 'vault';
const KEY = 'session';

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function store<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('vchat', 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = f(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function save(session: Session): Promise<void> {
  const wrap = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = JSON.stringify({
    ...session,
    signingKey: toBase64(session.signingKey),
    storageKey: toBase64(session.storageKey),
  });
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrap, new TextEncoder().encode(plain));
  const kept: Kept = { wrap, iv, sealed, used: Date.now() };
  await store('readwrite', (s) => s.put(kept, KEY));
}

/** The saved session, or null (never saved, or unused too long). */
export async function load(): Promise<Session | null> {
  const kept = (await store('readonly', (s) => s.get(KEY))) as Kept | undefined;
  if (!kept || Date.now() - kept.used > IDLE_MS) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.iv }, kept.wrap, kept.sealed);
    const session = JSON.parse(new TextDecoder().decode(plain));
    await store('readwrite', (s) => s.put({ ...kept, used: Date.now() }, KEY));
    return {
      ...session,
      signingKey: fromBase64(session.signingKey),
      storageKey: fromBase64(session.storageKey),
    };
  } catch {
    return null;
  }
}

/** Still in use (a tab can stay open for weeks). */
export async function touch(): Promise<void> {
  const kept = (await store('readonly', (s) => s.get(KEY))) as Kept | undefined;
  if (kept) await store('readwrite', (s) => s.put({ ...kept, used: Date.now() }, KEY));
}

export async function clear(): Promise<void> {
  await store('readwrite', (s) => s.delete(KEY));
}

/** Delete the encrypted databases. Only when nothing has them open. */
export async function deleteFiles(): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    const names: string[] = [];
    for await (const name of root.keys()) names.push(name);
    for (const name of names) await root.removeEntry(name, { recursive: true }).catch(() => {});
  } catch {
    // No such storage here (some private windows): nothing was kept.
  }
}
