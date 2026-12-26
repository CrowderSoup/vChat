// The window's only way out: Tauri commands (src-tauri/src/lib.rs), or, in the
// browser app, the same commands to a worker (src/web/). Outside
// Tauri (`npm run dev` in a browser) a small fake backend stands in, so the
// screens can be worked on without a phone or a server.
import { web } from "#web";

export type User = { handle: string; display_name: string };
export type Device = { id: string; name: string; platform: string };
export type Status =
  | { state: "signed_out" }
  /** Browser app: another tab has vChat open. */
  | { state: "elsewhere" }
  | {
      state: "signed_in";
      user: User;
      device: Device;
      server: string;
      /** Browser app: kept across visits ("Remember this computer"). */
      remembered?: boolean;
    };
export type SignInStarted = {
  user_code: string;
  link: string;
  expires_in: number;
};
export type PushStatus = {
  supported: boolean;
  granted: boolean;
  registered: boolean;
};
export type SignInResult =
  | { result: "signed_in"; user: User }
  | { result: "denied" }
  | { result: "expired" }
  | { result: "cancelled" };
export type Chat = {
  id: string;
  kind: "dm" | "channel" | "space" | string;
  peer_handle: string | null;
  title: string | null;
  space: string | null;
  notify: "all" | "mentions" | "none" | string;
  save_photos: boolean;
};
export type PhotoRef = {
  blob: string;
  width: number;
  height: number;
  preview: string;
  size: number;
  /** "image/gif" for a GIF sent as itself (it plays); absent: a JPEG. */
  mime?: string | null;
};
export type Message = {
  id: string;
  chat: string;
  sender_handle: string;
  body: string;
  kind: string;
  sent_at: number;
  outgoing: boolean;
  state: "pending" | "sent" | "failed";
  /** Outgoing: on a device of everyone else in the chat (✓✓). Never "read". */
  delivered: boolean;
  mentions: string[];
  /** The first photo; `photos` has them all (one for a single photo). */
  photo: PhotoRef | null;
  photos?: PhotoRef[];
  link?: LinkPreview | null;
  reactions: { emoji: string; handles: string[] }[];
  /** The message this one quotes, and what it said. */
  reply_to?: string | null;
  reply_preview?: ReplyPreview | null;
  /** The quoted message is on this device and the preview is from it;
   * otherwise the preview is only the sender's word. */
  reply_found?: boolean;
};
/** A quoted message: who sent it (handle) and the start of its text. */
export type ReplyPreview = { sender: string; text: string };
/** A photo ready to send (base64 JPEG, see preparePhoto), or a GIF as it
 * came (`mime` "image/gif", the bytes in `jpeg`). */
export type NewPhoto = {
  jpeg: string;
  width: number;
  height: number;
  preview: string;
  mime?: string;
};
/** The most photos in one message (the core's MAX_PHOTOS). */
export const MAX_PHOTOS = 10;
/** A link's card inside a message, made by the sender's device. */
export type LinkPreview = {
  url: string;
  title?: string;
  description?: string;
  site?: string;
  image?: string;
};
/** What this device found at a link (the image as served, to shrink). */
export type LinkPage = {
  url: string;
  title: string | null;
  description: string | null;
  site: string | null;
  image: string | null;
  image_type: string | null;
};
export type PendingDevice = {
  id: string;
  name: string;
  platform: string;
  code: string;
};
/** Another of your devices, in your chats. */
export type OwnDevice = {
  id: string;
  name: string;
  platform: string;
  last_seen: string | null;
};
export type LinkStatus = {
  code: string;
  awaiting: boolean;
  pending: PendingDevice[];
};
/** Something shared into vChat from another app (Android's share sheet):
 * the chat picked there, if any, text, and photos (for shared_photo), and
 * how many photos were left out (too big, or unreadable). */
export type Shared = {
  chat: string | null;
  text: string;
  photos: string[];
  skipped: number;
};
/** What the phone's model found in a message (lib/suggest.ts). */
export type Extracted = { entities: import('./suggest.ts').Entity[]; ready: boolean };
export type VtodoStatus = { connected: boolean; username: string | null };
export type VtodoConnectResult =
  | { result: 'connected'; username: string }
  | { result: 'denied' }
  | { result: 'expired' }
  | { result: 'cancelled' };
export type VtodoWorkspace = { id: number; name: string; kind: string; can_write: boolean };
export type VtodoProject = { id: number; name: string };
export type ChatSummary = {
  chat: Chat;
  last: Message | null;
  unread: number;
  space_title: string | null;
};

type Commands = {
  status: [Record<string, never>, Status];
  refresh: [Record<string, never>, Status];
  /** `remember`: browser app only. */
  sign_in_start: [{ name: string; remember?: boolean }, SignInStarted];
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
  send: [
    {
      chat: string;
      text: string;
      link?: LinkPreview | null;
      reply_to?: string | null;
    },
    Message,
  ];
  typing: [{ chat: string }, null];
  link_preview: [{ url: string }, LinkPage | null];
  open_web: [{ url: string }, null];
  retry: [{ message: string }, null];
  sync_now: [Record<string, never>, null];
  set_live: [{ on: boolean }, null];
  take_open_chat: [Record<string, never>, string | null];
  take_share: [Record<string, never>, Shared | null];
  shared_photo: [{ path: string }, { mime: string; data: string }];
  /** Pictures a keyboard inserted (Gboard's GIFs), once: paths for
   * shared_photo. Ask on 'vchat-received-content'. */
  take_received: [Record<string, never>, string[]];
  drop_share: [Record<string, never>, null];
  opened_chat: [{ chat: string }, null];
  font_scale: [Record<string, never>, number];
  spaces: [Record<string, never>, Chat[]];
  create_space: [{ name: string }, Chat];
  create_channel: [{ space: string; name: string }, Chat];
  invite: [{ space: string; handle: string }, boolean];
  waiting: [{ chat: string }, string[]];
  leave_chat: [{ chat: string }, null];
  members: [{ space: string }, string[]];
  chat_info: [{ chat: string }, Chat];
  rename: [{ chat: string; title: string }, Chat];
  set_notify: [{ chat: string; mode: string }, null];
  set_save_photos: [{ chat: string; on: boolean }, null];
  /** Encrypt and upload one photo for a message in `chat`; returns its
   * staged id (Rust keeps the rest). */
  upload_photo: [{ chat: string } & NewPhoto, string];
  /** Uploaded photos not going to be sent after all. */
  discard_photos: [{ staged: string[] }, null];
  send_photos: [
    {
      chat: string;
      staged: string[];
      caption: string;
      reply_to?: string | null;
    },
    Message,
  ];
  photo: [{ message: string; index?: number }, string];
  save_photo: [{ message: string; index?: number }, null];
  react: [{ message: string; emoji: string }, Message];
  platform: [
    Record<string, never>,
    "android" | "linux" | "macos" | "ios" | "web",
  ];
  link_status: [Record<string, never>, LinkStatus];
  own_devices: [Record<string, never>, OwnDevice[]];
  approve_device: [{ device: string }, null];
  reject_device: [{ device: string }, null];
  // Suggested actions (lib/suggest.ts, ActionChips.svelte).
  extract_entities: [{ text: string; reference_time_ms: number }, Extracted];
  open_calendar: [
    {
      title: string;
      begin_ms: number | null;
      end_ms: number | null;
      all_day: boolean;
      location: string | null;
      description: string | null;
    },
    null,
  ];
  open_map: [{ address: string }, null];
  vtodo_status: [Record<string, never>, VtodoStatus];
  vtodo_connect_start: [Record<string, never>, SignInStarted];
  vtodo_connect_open: [Record<string, never>, null];
  vtodo_connect_wait: [Record<string, never>, VtodoConnectResult];
  vtodo_connect_cancel: [Record<string, never>, null];
  vtodo_disconnect: [Record<string, never>, null];
  vtodo_workspaces: [Record<string, never>, VtodoWorkspace[]];
  vtodo_projects: [{ workspace: number }, VtodoProject[]];
  vtodo_add_task: [
    { workspace: number; project: number | null; title: string; notes: string; due: string | null },
    number,
  ];
};

const inTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export async function call<K extends keyof Commands>(
  name: K,
  args: Commands[K][0] = {} as Commands[K][0],
): Promise<Commands[K][1]> {
  if (inTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke(name, args);
  }
  if (web) return web.call(name, args) as Promise<Commands[K][1]>;
  return fake(name, args) as Promise<Commands[K][1]>;
}

/** Called whenever chats or messages may have changed (a sync, a send). */
export async function onChanged(callback: () => void): Promise<() => void> {
  if (inTauri) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen("vchat-changed", () => callback());
  }
  if (web) return web.onChanged(callback);
  fakeListeners.add(callback);
  return () => fakeListeners.delete(callback);
}

/** Someone else is typing in a chat (only while the app is open). */
export type Typing = { chat: string; handle: string };

/** Called when someone in a chat is typing (the server's live signal). */
export async function onTyping(
  callback: (typing: Typing) => void,
): Promise<() => void> {
  if (inTauri) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<Typing>("vchat-typing", (e) => callback(e.payload));
  }
  if (web) return web.onTyping(callback);
  fakeTyping.add(callback);
  return () => fakeTyping.delete(callback);
}

/** This is the browser app, not the phone's or desktop's. */
export const inBrowser = web !== null;

/** Browser app: called when another tab takes vChat over. */
export function onTaken(callback: () => void): () => void {
  return web?.onTaken(callback) ?? (() => {});
}

/** Browser app: called with whether the browser offers to install it. */
export function onInstallable(callback: (can: boolean) => void): () => void {
  return web?.onInstallable(callback) ?? (() => {});
}

/** Browser app: install it, with its own window and icon. */
export async function install(): Promise<void> {
  await web?.install();
}

/** Browser app: the unread count on the installed app's icon. */
export function badge(count: number): void {
  web?.badge(count);
}

/** Browser app: take vChat over from the other tab. */
export async function useHere(): Promise<void> {
  await web?.useHere();
}

/** "Show when I'm typing" (on unless turned off), kept on this device. */
const SHOW_TYPING = "vchat-show-typing";
export function showTyping(): boolean {
  return typeof localStorage === "undefined" || localStorage.getItem(SHOW_TYPING) !== "off";
}
export function setShowTyping(on: boolean) {
  localStorage.setItem(SHOW_TYPING, on ? "on" : "off");
}

/** Who's typing, as the chat shows it: the DM's display name for the other
 * person, otherwise their handle. */
export function typingName(chat: Chat, handle: string): string {
  const peer = chat.kind === "dm" && chat.peer_handle?.toLowerCase() === handle.toLowerCase();
  return peer && chat.title ? chat.title : handle;
}

/** The name a chat goes by: "#general" for a channel, else their display
 * name, else their handle. */
export function chatName(chat: Chat): string {
  if (chat.kind === "channel") return `#${chat.title ?? "channel"}`;
  return chat.title || (chat.peer_handle ? `@${chat.peer_handle}` : "Chat");
}

/** The biggest GIF sent as itself; a bigger one goes as a still photo
 * (Rust's GIF_MAX). */
export const MAX_GIF_BYTES = 8 * 1024 * 1024;

/** A GIF sent as itself (it plays), not a JPEG. */
export function isGif(photo: PhotoRef | null | undefined): boolean {
  return photo?.mime === "image/gif";
}

/** What a photo message is in a line of text: "Photo", "GIF", "3 photos". */
export function photoLabel(m: Message): string {
  const photos = photosOf(m);
  const gifs = photos.length > 0 && photos.every(isGif);
  if (photos.length <= 1) return gifs ? "GIF" : "Photo";
  return gifs ? `${photos.length} GIFs` : `${photos.length} photos`;
}

/** Whether a picked or shared file is a GIF (by its first bytes, since
 * shared files and keyboard GIFs don't always say). */
export async function isGifFile(file: File): Promise<boolean> {
  if (file.type === "image/gif") return true;
  try {
    const head = new Uint8Array(await file.slice(0, 6).arrayBuffer());
    return String.fromCharCode(...head).startsWith("GIF8");
  } catch {
    return false;
  }
}

/** A message's photos: `photos`, or the one `photo` (older cores). */
export function photosOf(m: Message): PhotoRef[] {
  if (m.photos?.length) return m.photos;
  return m.photo ? [m.photo] : [];
}

/** The quote for replying to a message, as the core makes it: the text cut
 * to 80 characters, or "Photo" for a photo without a caption. */
export function quoteOf(m: Message): ReplyPreview {
  const body = m.body.split(/\s+/).filter(Boolean).join(" ");
  let text = body;
  if (!body && photosOf(m).length) text = "Photo";
  else if ([...body].length > 80)
    text = [...body].slice(0, 79).join("").trimEnd() + "…";
  return { sender: m.sender_handle, text };
}

/** Who a handle is in a chat: "You", the DM's display name, or the handle. */
export function personName(handle: string, me: string, chat: Chat): string {
  if (handle.toLowerCase() === me.toLowerCase()) return "You";
  if (chat.kind === "dm" && chat.peer_handle?.toLowerCase() === handle.toLowerCase())
    return chat.title || handle;
  return handle;
}

/** The reactions everyone gets one tap away; anything else via the keyboard. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

/** The first emoji in what was typed (one grapheme: 👨‍👩‍👧 and 👍🏽 count as
 * one), or null if it isn't an emoji. */
export function firstEmoji(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const first =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? (new Intl.Segmenter(undefined, { granularity: "grapheme" })
          .segment(trimmed)
          [Symbol.iterator]()
          .next().value?.segment ?? "")
      : Array.from(trimmed)[0];
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(first)
    ? first
    : null;
}

/** Split a message into text and @mentions, for highlighting. */
const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

/** A link pasted in a text, without the punctuation that ends a sentence. */
function trimUrl(url: string): string {
  let out = url.replace(/[.,;:!?]+$/, "");
  // A closing bracket the link didn't open: "(see https://x.y/z)".
  while (/[)\]]$/.test(out)) {
    const close = out.slice(-1);
    const open = close === ")" ? "(" : "[";
    if (out.split(open).length >= out.split(close).length) break;
    out = out.slice(0, -1);
  }
  return out;
}

/** The first web link in a text. */
export function firstUrl(text: string): string | null {
  const match = text.match(URL_RE);
  return match ? trimUrl(match[0]) : null;
}

export type Part = { text: string; mention?: boolean; url?: string };

/** A message body as text, @mentions and links. */
export function bodyParts(body: string): Part[] {
  const parts: Part[] = [];
  let last = 0;
  for (const match of body.matchAll(URL_RE)) {
    const at = match.index ?? 0;
    const url = trimUrl(match[0]);
    if (at > last) parts.push(...mentionParts(body.slice(last, at)));
    parts.push({ text: url, url });
    last = at + url.length;
  }
  if (last < body.length) parts.push(...mentionParts(body.slice(last)));
  return parts;
}

/** A page this device fetched → the card to send: the image shrunk to a
 * small JPEG (no metadata), or left out if it won't decode or fit. */
export async function cardFrom(page: LinkPage): Promise<LinkPreview> {
  const card: LinkPreview = { url: page.url };
  if (page.title) card.title = page.title;
  if (page.description) card.description = page.description;
  if (page.site) card.site = page.site;
  if (page.image && page.image_type) {
    try {
      const img = new Image();
      img.src = `data:${page.image_type};base64,${page.image}`;
      await img.decode();
      const drawable = {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
      };
      for (const [edge, quality] of [
        [480, 0.72],
        [320, 0.6],
      ] as const) {
        const small = await encode(drawable, edge, quality);
        if (small.data.length <= 120_000) {
          card.image = small.data;
          break;
        }
      }
    } catch {
      // No picture, then.
    }
  }
  return card;
}

export function mentionParts(
  body: string,
): { text: string; mention: boolean }[] {
  const parts: { text: string; mention: boolean }[] = [];
  const re = /@[A-Za-z0-9_.-]*[A-Za-z0-9_-]/g;
  let last = 0;
  for (const match of body.matchAll(re)) {
    const at = match.index ?? 0;
    if (at > 0 && !/\s/.test(body[at - 1])) continue;
    if (at > last) parts.push({ text: body.slice(last, at), mention: false });
    parts.push({ text: match[0], mention: true });
    last = at + match[0].length;
  }
  if (last < body.length)
    parts.push({ text: body.slice(last), mention: false });
  return parts;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

type Drawable = {
  source: CanvasImageSource;
  width: number;
  height: number;
  close?: () => void;
};

function draw(image: Drawable, maxEdge: number): HTMLCanvasElement {
  const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  canvas
    .getContext("2d")!
    .drawImage(image.source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** A canvas as a base64 JPEG. Not toBlob: Chrome does that work only when
 * the page is idle, so on a busy page each one can wait a second or more.
 * This takes about a tenth of one, at once. */
function jpegOf(canvas: HTMLCanvasElement, quality: number): string {
  const [head, data] = canvas.toDataURL("image/jpeg", quality).split(",");
  if (head !== "data:image/jpeg;base64" || !data)
    throw new Error("Couldn't re-encode the photo");
  return data;
}

async function encode(image: Drawable, maxEdge: number, quality: number) {
  const canvas = draw(image, maxEdge);
  return {
    data: jpegOf(canvas, quality),
    width: canvas.width,
    height: canvas.height,
  };
}

/** Decode a picked file, upright. Android WebViews differ in what they
 * accept, so try the ways in turn: an <img> (applies EXIF orientation by
 * itself), then createImageBitmap. */
async function decode(file: File): Promise<Drawable> {
  const errors: string[] = [];
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (e) {
    URL.revokeObjectURL(url);
    errors.push(`img: ${(e as Error)?.message ?? e}`);
  }
  for (const options of [
    { imageOrientation: "from-image" } as ImageBitmapOptions,
    undefined,
  ]) {
    try {
      const bitmap = await createImageBitmap(file, options);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch (e) {
      errors.push(`bitmap: ${(e as Error)?.message ?? e}`);
    }
  }
  throw new Error(
    `Couldn't open that photo (${file.type || "unknown type"}, ${Math.round(file.size / 1024)} KB): ${errors.join("; ")}`,
  );
}

/** A picked photo, ready to send: at most 2048 px, re-encoded as JPEG (which
 * drops EXIF, location included), plus a tiny preview. A GIF (`gif`) goes
 * as it is, so it still plays (GIFs carry no EXIF); its preview is its
 * first frame. */
export async function preparePhoto(file: File, gif = false): Promise<NewPhoto> {
  return (await prepare(file, gif)).photo;
}

/** The photo, and a small JPEG of it to show. The camera's full picture is
 * decoded and scaled once (the slow part); the small ones come from that. */
async function prepare(file: File, gif: boolean) {
  if (!file.size)
    throw new Error("That photo came through empty. Try picking it again.");
  const image = await decode(file);
  try {
    const { width, height } = image;
    const canvas = draw(image, 2048);
    const scaled = {
      source: canvas,
      width: canvas.width,
      height: canvas.height,
    };
    const preview = jpegOf(draw(scaled, 24), 0.5);
    const small = jpegOf(draw(scaled, 240), 0.7);
    const photo: NewPhoto =
      gif && file.size <= MAX_GIF_BYTES
        ? {
            jpeg: toBase64(await file.arrayBuffer()),
            width,
            height,
            preview,
            mime: "image/gif",
          }
        : {
            jpeg: jpegOf(canvas, 0.85),
            width: canvas.width,
            height: canvas.height,
            preview,
          };
    return { photo, small };
  } finally {
    image.close?.();
  }
}

/** A shared photo, ready for the composer's tray: the File for
 * preparePhoto, and a data: URL to show it (the CSP allows no blob: URLs).
 * `gif`: a GIF to send as itself (one over MAX_GIF_BYTES isn't: it goes as
 * a still photo, and `big` says so). */
export type SharedImage = {
  id: number;
  file: File;
  url: string;
  gif?: boolean;
  big?: boolean;
};

async function gifness(file: File) {
  if (!(await isGifFile(file))) return {};
  return file.size <= MAX_GIF_BYTES ? { gif: true } : { big: true };
}

/** What to put in a chat's composer once it opens: shared text, and the
 * shared photos' paths (loaded one at a time, by the composer). */
export type Draft = {
  chat: string;
  text: string;
  photos: string[];
  /** Why some photos didn't come along, if they didn't. */
  note: string;
};

let sharedIds = 0;

/** A photo shared into vChat. Read once: Rust deletes its copy. */
export async function sharedPhoto(path: string): Promise<SharedImage> {
  const { mime, data } = await call("shared_photo", { path });
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const file = new File([bytes], "shared", { type: mime });
  return {
    id: ++sharedIds,
    file,
    url: `data:${mime};base64,${data}`,
    ...(await gifness(file)),
  };
}

/** A picked photo for the composer's tray, with a small JPEG to show (a
 * data: URL: the CSP allows no blob: URLs), and ready to upload. */
export async function openPhoto(
  file: File,
): Promise<{ image: SharedImage; photo: NewPhoto }> {
  const kind = await gifness(file);
  const { photo, small } = await prepare(file, "gif" in kind);
  // A GIF plays in the tray too (as itself, if it's not huge).
  const url =
    photo.mime === "image/gif" && file.size <= 2 * 1024 * 1024
      ? `data:image/gif;base64,${photo.jpeg}`
      : `data:image/jpeg;base64,${small}`;
  return { image: { id: ++sharedIds, file, url, ...kind }, photo };
}

/** "4:52 PM" today, "Mon" this week, "Nov 30" before that. */
export function when(ms: number, now: Date = new Date()): string {
  const date = new Date(ms);
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay)
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = (now.getTime() - ms) / 86_400_000;
  if (days < 6) return date.toLocaleDateString([], { weekday: "short" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** "Chrome on Windows": what the browser app calls itself. */
export function browserName(ua: string = navigator.userAgent): string {
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const system = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /iPhone|iPad/.test(ua)
        ? "iOS"
        : /Mac OS X/.test(ua)
          ? "Mac"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return system ? `${browser} on ${system}` : browser;
}

/** A name for this device the person will recognise on the approval page:
 * the phone's model from the WebView's user agent ("Pixel 8"). */
export function deviceName(ua: string = navigator.userAgent): string {
  const android = /Android [^;)]+;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/.exec(
    ua,
  );
  if (android && android[1] && android[1] !== "K")
    return android[1].trim().slice(0, 80);
  if (/Android/.test(ua)) return "Android phone";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Linux/.test(ua)) return "Linux computer";
  return "Phone";
}

// --- the browser stand-in -------------------------------------------------

// ?signed in the browser starts signed in (screenshots).
let fakeSignedIn =
  typeof location !== "undefined" && new URLSearchParams(location.search).has("signed");
let fakeGranted = false;
let fakeCancelled = false;
const fakeListeners = new Set<() => void>();
const fakeTyping = new Set<(t: Typing) => void>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fakeChat: Chat = {
  id: "chat-avery",
  kind: "dm",
  peer_handle: "AveryQuinn",
  title: "Avery",
  space: null,
  notify: "all",
  save_photos: false,
};
const fakeSpace: Chat = {
  ...fakeChat,
  id: "space-1",
  kind: "space",
  peer_handle: null,
  title: "Household",
};
const fakeGeneral: Chat = {
  ...fakeChat,
  id: "chan-1",
  kind: "channel",
  peer_handle: null,
  title: "general",
  space: "space-1",
};
const minute = 60_000;
const fakeMessages: Message[] = [
  ["AveryQuinn", "Are we still doing tacos tonight?", 6, false],
  ["aaron", "Yes! I'll grab tortillas on the way home", 5, true],
  ["AveryQuinn", "Perfect. Also 10 miles Saturday?", 3, false],
  // Suggested actions (design screen 13).
  ["AveryQuinn", "Mom invited us for dinner Saturday at 6", 2.5, false],
  ["AveryQuinn", "Also can you grab dog food on the way home?", 1.5, false],
  ["AveryQuinn", "Vet moved to 2140 Oak St, same time", 0.5, false],
].map(([sender, body, ago, outgoing], i) => ({
  id: `m${i}`,
  chat: fakeChat.id,
  sender_handle: sender as string,
  body: body as string,
  kind: "text",
  sent_at: Date.now() - (ago as number) * minute,
  outgoing: outgoing as boolean,
  state: "sent",
  delivered: true,
  mentions: [],
  photo: null,
  reactions: i === 0 ? [{ emoji: "❤️", handles: ["aaron"] }] : [],
}));
// Six photos from the zoo, and a reply quoting the first message.
const fakeRef = (n: number): PhotoRef => ({
  blob: `blob-${n}`,
  width: 4,
  height: 3,
  preview: "",
  size: 1,
});
const zoo = [0, 1, 2, 3, 4, 5].map(fakeRef);
// A GIF from Avery (it plays: a ball going back and forth).
const fakeGif = "data:image/gif;base64,R0lGODlhoAB4APIAAHSffp+gdPOiYSqdj0yehwAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAAoAB4AAAD/zi63P4wykmrvTjrzbv/YCiOZGmeaKqubOu+cCzPdG3feK7vfO//wKBwSCwaj8ikcslsOp/QqHRKrVqv2Kx2y+16v+CweEwum8/otHrNbrvf8Lh8Tq/b7/g0ARAQ+P0BAAR5KQR9f4iJAYOEIoaJkJCLjR+HkZeIAZQbBJiekIybFZ2fpX+hohGkpqyoqQ2rrK2vD7K2frQNlremmrkDsbymrqK7wqW+r8HHpcSNxsyfyaLRt8rVts54ANiyAKnQ3ZfTjeKyqeas6Oml6+ye7u+X4PLjqdz1kN+iy/naePkg0Qr3jhylfu/+5SFozuAmhOYUEmKIzWE8dr8YQIwm8VIhu478ImaEsFEWyFwUpY0clVLSyZXAWgqYBFPDHmOBXtbcybOnz59AgwodSrSo0aNIkypdyrSp06dQo0qdSrWq1atYs2rdyrWr169gw4odiycBACH5BAAZAAAALAAAAACgAHgAAAP/OLrc/jDKSau9OOvNu/9gKI5kaZ5oqq5s675wLM90bd94ru987//AoHBILBqPyKRyyWw6n9CodEqtWq/YrHbL7Xq/4LB4TC6bz+i0es1uu9/wuHxOr9vv+LyKAAgI/n8BAAR6KAR+gImKAYSFIYeKkZGMjh6IkpiJAZUaBJmfkY2cFJ6gpoCioxClp62pqgysra6wDrO3f7UMl7inm7qyvaevnLzCpr+qwcemxIXGzKDJnNG4ytW3zngA2LMAo9DdmNOF4rOj5q3o6abr7J/u75jg8uOj3PWR35zL+dp4+SLBCveOnKN+7/7lIWjOYCWE5hTqYYjNYTx2umLJk/iQUB1HfhEzrur2sRZFaSIrQLpFKaWFldJKumzAx5ggmTNz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDGkkAACH5BAAZAAAALAAAAACgAHgAAAP/OLrc/jDKSau9OOvNu/9gKI5kaZ5oqq5s675wLM90bd94ru987//AoHBILBqPyKRyyWw6n9CodEqtWq/YrHbL7Xq/4LB4TC6bz+i0es1uu9/wuHxOr9vv+DyXAAgI/n8BAAR6KAR+gImKAYSFIYeKkZGMjh6IkpiJAZUaBJmfkY2cFJ6gpoCioxClp62pqgysra6wDrO3f7UMl7inm7qyvaevnLzCpr+qwcemxIXGzKDJnNG4ytW3zngA2LMAo9DdmNOF4rOj5q3o6abr7J/u75jg8uOj3PWR35zL+dp4+SLBCveOnKN+7/7lIWjOYCWE5hTqYYjNYTx2umLJk/iQUB1HfhEzrur2sRZFaSIrQLpFKaWFldJKumzAx5ggmTNz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDUkgAACH5BAAZAAAALAAAAACgAHgAAAP/OLrc/jDKSau9OOvNu/9gKI5kaZ5oqq5s675wLM90bd94ru987//AoHBILBqPyKRyyWw6n9CodEqtWq/YrHbL7Xq/4LB4TC6bz+i0es1uu9/wuHxOr9vv+LyKAAgI/n8BAAR6KAR+gImKAYSFIYeKkZGMjh6IkpiJAZUaBJmfkY2cFJ6gpoCioxClp62pqgysra6wDrO3f7UMl7inm7qyvaevnLzCpr+qwcemxIXGzKDJnNG4ytW3zngA2LMAo9DdmNOF4rOj5q3o6abr7J/u75jg8uOj3PWR35zL+dp4+SLBCveOnKN+7/7lIWjOYCWE5hTqYYjNYTx2umLJk/iQUB1HfhEzrur2sRZFaSIrQLpFKaWFldJKumzAx5ggmTNz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDGkkAADs=";
const gifRef: PhotoRef = { ...fakeRef(0), width: 160, height: 120, mime: "image/gif" };
fakeMessages.push(
  {
    ...fakeMessages[2],
    id: "m-zoo",
    body: "Zoo day!!",
    kind: "photo",
    sent_at: Date.now() - 2 * minute,
    photo: zoo[0],
    photos: zoo,
    reactions: [],
  },
  {
    ...fakeMessages[2],
    id: "m-gif",
    body: "",
    kind: "photo",
    sent_at: Date.now() - 1.5 * minute,
    photo: gifRef,
    photos: [gifRef],
    reactions: [],
  },
  {
    ...fakeMessages[1],
    id: "m-reply",
    body: "Thai! I've been craving it",
    sent_at: Date.now() - minute,
    reply_to: "m0",
    reply_preview: quoteOf(fakeMessages[0]),
    reply_found: true,
    reactions: [],
  },
  {
    ...fakeMessages[2],
    id: "m-old-quote",
    body: "Still on for that?",
    sent_at: Date.now() - minute / 2,
    reply_to: "m-from-before-this-phone",
    reply_preview: { sender: "AveryQuinn", text: "Dinner at Grandma's on Sunday, 5pm" },
    reply_found: false,
    reactions: [],
  },
);
/** Photos uploaded in the browser, not yet sent. */
const fakeStaged = new Map<string, NewPhoto>();
let fakeUploads = 0;
/** Photos sent in the browser: shown as picked. */
const fakePhotos = new Map<string, string>();
function fakePicture(message: string, index: number): string {
  const sent = fakePhotos.get(`${message}/${index}`);
  if (sent) return sent;
  if (message === "m-gif") return fakeGif;
  const hue = (index * 57 + 150) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl(${hue} 45% 55%)"/><text x="200" y="165" font-size="64" text-anchor="middle" fill="white" font-family="sans-serif">${index + 1}</text></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
function fakeQuote(replyTo: string | null | undefined) {
  const quoted = replyTo && fakeMessages.find((m) => m.id === replyTo);
  return quoted
    ? { reply_to: quoted.id, reply_preview: quoteOf(quoted), reply_found: true }
    : { reply_to: null, reply_preview: null, reply_found: false };
}
function fakeSending(message: Message): Message {
  fakeMessages.push(message);
  const changed = () => fakeListeners.forEach((l) => l());
  // ✓ when the server has it, ✓✓ when it's on her phone; then she types
  // a reply.
  setTimeout(() => {
    message.state = "sent";
    changed();
  }, 1200);
  setTimeout(() => {
    message.delivered = true;
    changed();
    fakeTyping.forEach((l) => l({ chat: message.chat, handle: "AveryQuinn" }));
  }, 3000);
  setTimeout(() => {
    fakeMessages.push({
      id: `m${fakeMessages.length}`,
      chat: message.chat,
      sender_handle: "AveryQuinn",
      body: "👍",
      kind: "text",
      sent_at: Date.now(),
      outgoing: false,
      state: "sent",
      delivered: false,
      mentions: [],
      photo: null,
      reactions: [],
    });
    changed();
  }, 6500);
  return message;
}
let fakeUnread = 1;
let fakeVtodo: string | null = null;
let fakeVtodoCancelled = false;

/** Stands in for ML Kit in the browser: a weekday "at 6", a street address. */
function fakeExtract(text: string, reference: number): Extracted {
  const entities: Extracted['entities'] = [];
  const day = /\b(sun|mon|tues|wednes|thurs|fri|satur)day(?: at (\d{1,2})(?::(\d\d))?)?/i.exec(text);
  if (day) {
    const names = ['sun', 'mon', 'tues', 'wednes', 'thurs', 'fri', 'satur'];
    const date = new Date(reference);
    const ahead = (names.indexOf(day[1].toLowerCase()) - date.getDay() + 7) % 7;
    date.setDate(date.getDate() + ahead);
    const hour = day[2] ? Number(day[2]) : 0;
    date.setHours(hour && hour < 8 ? hour + 12 : hour, Number(day[3] ?? 0), 0, 0);
    entities.push({
      type: 'datetime',
      start: day.index,
      end: day.index + day[0].length,
      text: day[0],
      datetime_ms: date.getTime(),
      granularity: day[2] ? 'hour' : 'day',
    });
  }
  const street = /\b\d{2,5} [A-Z][a-z]+ (?:St|Ave|Rd|Blvd|Dr|Ln|Way|Ct)\b\.?/.exec(text);
  if (street)
    entities.push({ type: 'address', start: street.index, end: street.index + street[0].length, text: street[0] });
  return { entities, ready: true };
}

async function fake(name: keyof Commands, args: unknown): Promise<unknown> {
  const user = { handle: "aaron", display_name: "Aaron" };
  const device = { id: "demo", name: "Pixel 8", platform: "android" };
  const signedIn = (): Status => ({
    state: "signed_in",
    user,
    device,
    server: "https://vchat.crowdersoup.com",
  });
  const a = args as Record<string, string>;
  switch (name) {
    case "status":
    case "refresh":
      return fakeSignedIn ? signedIn() : { state: "signed_out" };
    case "sign_in_start":
      fakeCancelled = false;
      return {
        user_code: "KXQF-7M2P",
        link: "https://vchat.crowdersoup.com/link?code=KXQF-7M2P",
        expires_in: 600,
      };
    case "sign_in_wait":
      await sleep(3000);
      if (fakeCancelled) return { result: "cancelled" };
      fakeSignedIn = true;
      return { result: "signed_in", user };
    case "sign_in_cancel":
      fakeCancelled = true;
      return null;
    case "sign_out":
      fakeSignedIn = false;
      return { state: "signed_out" };
    case "push_status":
      return { supported: true, granted: fakeGranted, registered: fakeGranted };
    case "push_enable":
      fakeGranted = true;
      return { supported: true, granted: true, registered: true };
    case "push_test":
      return { scheduled_in: 15, push: true };
    case "chats":
      return [
        { chat: fakeGeneral, last: null, unread: 0, space_title: "Household" },
        {
          chat: fakeChat,
          last: fakeMessages[fakeMessages.length - 1],
          unread: fakeUnread,
          space_title: null,
        },
      ];
    case "spaces":
      return [fakeSpace];
    case "members":
      return ["AveryQuinn", "aaron"];
    case "chat_info":
      return (
        [fakeChat, fakeGeneral, fakeSpace].find((c) => c.id === a.chat) ??
        fakeChat
      );
    case "messages":
      fakeUnread = 0;
      return fakeMessages.filter((m) => m.chat === a.chat);
    case "start_dm":
      return fakeChat;
    case "platform":
      // ?android in the browser: lay out as the phone (calendar chips too).
      return new URLSearchParams(location.search).has("android") ? "android" : "linux";
    case "font_scale":
      // ?scale=1.3 in the browser stands in for Android's font size.
      return Number(new URLSearchParams(location.search).get("scale")) || 1;
    case "link_preview":
      return a.url.includes("nothing")
        ? null
        : {
            url: a.url,
            title: "Rick Astley - Never Gonna Give You Up (Official Video)",
            description:
              "The official video for “Never Gonna Give You Up” by Rick Astley.",
            site: "YouTube",
            image: null,
            image_type: null,
          };
    case "open_web":
    case "drop_share":
    case "opened_chat":
    case "open_map":
    case "open_calendar":
      return null;
    case "take_received":
      return [];
    case "take_share":
      // Nothing is ever shared into the browser stand-in.
      return null;
    case "extract_entities":
      return fakeExtract(a.text, Number((args as { reference_time_ms: number }).reference_time_ms));
    case "vtodo_status":
      return { connected: !!fakeVtodo, username: fakeVtodo };
    case "vtodo_connect_start":
      fakeVtodoCancelled = false;
      return {
        user_code: "KHQ-4TZ",
        link: "https://vtodo.crowdersoup.com/o/device/?user_code=KHQ-4TZ",
        expires_in: 600,
      };
    case "vtodo_connect_wait":
      await sleep(2000);
      if (fakeVtodoCancelled) return { result: "cancelled" };
      fakeVtodo = "aaron";
      return { result: "connected", username: fakeVtodo };
    case "vtodo_connect_cancel":
      fakeVtodoCancelled = true;
      return null;
    case "vtodo_disconnect":
      fakeVtodo = null;
      return null;
    case "vtodo_workspaces":
      return [
        { id: 1, name: "Personal", kind: "personal", can_write: true },
        { id: 2, name: "Household", kind: "shared", can_write: true },
      ];
    case "vtodo_projects":
      return Number(a.workspace) === 2
        ? [
            { id: 21, name: "Errands" },
            { id: 22, name: "House projects" },
          ]
        : [{ id: 11, name: "Running" }];
    case "vtodo_add_task":
      await sleep(400);
      return 42;
    case "waiting":
      return [];
    case "own_devices":
      return [
        {
          id: "d2",
          name: "Chrome on Windows",
          platform: "web",
          last_seen: new Date(Date.now() - 26 * 60 * minute).toISOString(),
        },
      ];
    case "link_status":
      return { code: "482 913", awaiting: false, pending: [] };
    case "react": {
      const m = fakeMessages.find((x) => x.id === a.message)!;
      const existing = m.reactions.find((r) => r.emoji === a.emoji);
      if (existing?.handles.includes("aaron"))
        existing.handles = existing.handles.filter((h) => h !== "aaron");
      else if (existing) existing.handles.push("aaron");
      else m.reactions.push({ emoji: a.emoji, handles: ["aaron"] });
      m.reactions = m.reactions.filter((r) => r.handles.length);
      return m;
    }
    case "photo":
      return fakePicture(a.message, Number(a.index ?? 0));
    case "save_photo":
      return null;
    case "upload_photo": {
      const photo = args as Commands["upload_photo"][0];
      await sleep(400);
      // ?flaky: the second upload fails once, to try a retry.
      fakeUploads += 1;
      if (new URLSearchParams(location.search).has("flaky") && fakeUploads === 2)
        throw { message: "Couldn't upload the photo. (pretend)" };
      const id = `staged-${fakeUploads}`;
      fakeStaged.set(id, photo);
      return id;
    }
    case "discard_photos":
      for (const id of (args as { staged: string[] }).staged) fakeStaged.delete(id);
      return null;
    case "send_photos": {
      const { staged, caption, reply_to } = args as Commands["send_photos"][0];
      const id = `m${fakeMessages.length}`;
      const refs = staged.map((sid, i) => {
        const p = fakeStaged.get(sid);
        if (!p) throw { message: "Those photos need uploading again" };
        fakeStaged.delete(sid);
        fakePhotos.set(`${id}/${i}`, `data:${p.mime ?? "image/jpeg"};base64,${p.jpeg}`);
        return { ...fakeRef(i), width: p.width, height: p.height, preview: p.preview, mime: p.mime ?? null };
      });
      return fakeSending({
        id,
        chat: a.chat,
        sender_handle: "aaron",
        body: caption,
        kind: "photo",
        sent_at: Date.now(),
        outgoing: true,
        state: "pending",
        delivered: false,
        mentions: [],
        photo: refs[0],
        photos: refs,
        reactions: [],
        ...fakeQuote(reply_to),
      });
    }
    case "send": {
      return fakeSending({
        id: `m${fakeMessages.length}`,
        chat: a.chat,
        sender_handle: "aaron",
        body: a.text,
        kind: "text",
        sent_at: Date.now(),
        outgoing: true,
        state: "pending",
        delivered: false,
        mentions: [],
        photo: null,
        link: (args as { link?: LinkPreview | null }).link ?? null,
        reactions: [],
        ...fakeQuote((args as { reply_to?: string | null }).reply_to),
      });
    }
    case "typing":
      return null;
    default:
      return null;
  }
}
