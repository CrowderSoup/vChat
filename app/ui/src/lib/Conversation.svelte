<script lang="ts">
  // Design screens 5 (a DM) and 6 (a channel). Sending shows a clock (in the
  // outbox), then one check once the server has it, two once it's on a
  // device of everyone else in the chat (never "read": there are no read
  // receipts). A failed message is outlined in red, tap to retry. In a
  // channel: who sent what, and @mentions of you get a teal edge. Photos
  // load (decrypt) when shown. Someone typing shows as dots at the bottom
  // (UI pass screen 5).
  // Design screens 7–9: swipe a bubble toward the middle (or long-press →
  // Reply) to quote it; pick several photos and they wait in a tray above
  // the composer, then go as one message with the text as their caption.
  import { onDestroy, tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import PhotoBubble from './PhotoBubble.svelte';
  import ReactionBar from './ReactionBar.svelte';
  import ActionChips from './ActionChips.svelte';
  import ActionFlow from './ActionFlow.svelte';
  import { pressActions } from './actions.svelte.ts';
  import {
    bodyParts,
    call,
    cardFrom,
    chatName,
    firstUrl,
    MAX_PHOTOS,
    personName,
    photosOf,
    openPhoto,
    preparePhoto,
    type NewPhoto,
    quoteOf,
    sharedPhoto,
    showTyping,
    type Chat,
    type Draft,
    type SharedImage,
    type LinkPreview,
    type Message,
  } from './backend.ts';

  let {
    chat,
    messages,
    me,
    spaceTitle,
    typingName = null,
    onback,
    onsent,
    oninfo,
    onphoto,
    draft = null,
    ondraft = () => {},
  }: {
    chat: Chat;
    messages: Message[];
    me: string;
    spaceTitle: string | null;
    /** Who's typing here right now, if anyone ("Avery"). */
    typingName?: string | null;
    onback: () => void;
    onsent: (m: Message) => void;
    oninfo: () => void;
    onphoto: (m: Message, index: number) => void;
    /** Shared from another app: text for the composer, photos for the tray. */
    draft?: Draft | null;
    /** The draft was taken in. */
    ondraft?: () => void;
  } = $props();

  let text = $state('');
  let error = $state('');
  let list: HTMLElement | undefined = $state();
  let picker: HTMLInputElement | undefined = $state();
  let field: HTMLTextAreaElement | undefined = $state();
  let reacting = $state<Message | null>(null);
  let replying = $state<Message | null>(null);
  // False once this conversation is closed: a send still finishing then
  // touches nothing on screen.
  let alive = true;

  // Photos waiting to be sent, picked here or shared from another app:
  // one tray, kept per chat so they don't follow you elsewhere. They go as
  // one message, the text as their caption. Each is uploaded on its own
  // (Rust keeps it, `staged`), so a failed one is all that's tried again.
  type TrayItem = SharedImage & { chat: string; failed?: boolean };
  let tray = $state<TrayItem[]>([]);
  let loadingTray = $state(0);
  let trayNote = $state('');
  const shown = $derived(tray.filter((t) => t.chat === chat.id));
  // Sends in progress, by chat: how many photos are up so far.
  let progress = $state<Record<string, { done: number; total: number }>>({});
  const busy = $derived(!!progress[chat.id]);

  /** Room for more photos in this chat's tray; says so when some don't fit. */
  function room(chatId: string, wanted: number) {
    const free = Math.max(0, MAX_PHOTOS - tray.filter((t) => t.chat === chatId).length);
    trayNote = wanted > free ? `Up to ${MAX_PHOTOS} photos at a time, so the first ${MAX_PHOTOS} are in.` : '';
    return free;
  }
  async function pick(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    await addFiles(files);
  }
  /** A picture pasted into the composer (a keyboard's GIF that came as a
   * paste, or a copied image): into the tray, as it is. Text pastes as
   * usual. */
  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
    if (!files.length || busy) return;
    event.preventDefault();
    addFiles(files);
  }
  async function addFiles(files: File[]) {
    if (!files.length) return;
    error = '';
    const chatId = chat.id;
    const kept = files.slice(0, room(chatId, files.length));
    loadingTray += kept.length;
    for (const file of kept) {
      try {
        const { image, photo } = await openPhoto(file);
        const item = { ...image, chat: chatId };
        if (alive) {
          tray = [...tray, item];
          early(item, photo);
        }
        if (alive && item.big) trayNote = bigGifNote;
      } catch (e) {
        if (alive) error = (e as { message?: string })?.message ?? "Couldn't open that photo.";
      } finally {
        loadingTray -= 1;
      }
    }
  }
  const bigGifNote = "That GIF is over 8 MB, so it'll go as a still photo. Remove it to not send it.";
  // Photos are encrypted and uploaded as soon as they're in the tray, two at
  // a time, so Send mostly has nothing left to wait for. By tray item id;
  // each gives the staged id. One that fails is forgotten, so asking again
  // tries again. (Removed again, the ciphertext is left in the bucket, with
  // its key gone, until the bucket deletes it.)
  const uploads = new Map<number, Promise<string>>();
  let uploading = 0;
  const queued: (() => void)[] = [];
  function upload(item: TrayItem, photo?: NewPhoto): Promise<string> {
    const { id, file, gif, chat: chatId } = item;
    const under = uploads.get(id);
    if (under) return under;
    const mine = (async () => {
      let removed = false;
      if (uploading >= 2) {
        await new Promise<void>((go) => queued.push(go));
        removed = !uploads.has(id);
      } else uploading += 1;
      try {
        if (removed) throw new Error('Removed');
        const ready = photo ?? (await preparePhoto(file, gif));
        photo = undefined;
        return await call('upload_photo', { chat: chatId, ...ready });
      } finally {
        const next = queued.shift();
        if (next) next();
        else uploading -= 1;
      }
    })();
    uploads.set(id, mine);
    mine.catch(() => {
      if (uploads.get(id) === mine) uploads.delete(id);
    });
    return mine;
  }
  /** Before Send: if it fails, Send tries again and says so. */
  function early(item: TrayItem, photo?: NewPhoto) {
    upload(item, photo).catch(() => {});
  }
  /** Uploaded, or being uploaded, but not going to be sent: Rust drops them. */
  function discard(items: TrayItem[]) {
    for (const { id } of items) {
      const staged = uploads.get(id);
      uploads.delete(id);
      staged?.then((s) => call('discard_photos', { staged: [s] })).catch(() => {});
    }
  }
  function unpick(item: TrayItem) {
    discard([item]);
    tray = tray.filter((t) => t !== item);
    trayNote = '';
  }
  // Another chat: the reply doesn't come along.
  $effect(() => {
    void chat.id;
    untrack(() => {
      replying = null;
      trayNote = '';
    });
  });

  function startReply(m: Message) {
    reacting = null;
    replying = m;
    tick().then(() => field?.focus());
  }

  // Tapping a quote shows the original, flashed for a moment. One this
  // phone doesn't have (from before it joined) just stays a quote, marked
  // as the sender's word for it.
  let flashing = $state<string | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  function jumpTo(event: Event, id: string) {
    event.stopPropagation();
    event.preventDefault();
    if (pressed) return;
    const line = list?.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!line) return;
    line.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashing = id;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (flashing = null), 1100);
  }
  // The link card for what's being typed: fetched by this device after a
  // pause, sent inside the encrypted message. ✕ drops it for that link.
  let card = $state<LinkPreview | null>(null);
  let cardUrl = $state<string | null>(null);
  let cardLoading = $state(false);
  let dropped = new Set<string>();
  let cardTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    // With photos in the tray the text is their caption: no card.
    const url = shown.length ? null : firstUrl(text);
    if (url === cardUrl) return;
    clearTimeout(cardTimer);
    card = null;
    cardUrl = url;
    cardLoading = false;
    if (!url || dropped.has(url)) return;
    cardTimer = setTimeout(async () => {
      cardLoading = true;
      try {
        const page = await call('link_preview', { url });
        const made = page ? await cardFrom(page) : null;
        if (cardUrl === url) card = made;
      } catch {
        // No card, then.
      } finally {
        if (cardUrl === url) cardLoading = false;
      }
    }, 600);
  });
  function dropCard() {
    if (cardUrl) dropped.add(cardUrl);
    card = null;
    cardLoading = false;
  }
  function openWeb(event: Event, url: string) {
    event.stopPropagation();
    event.preventDefault();
    if (pressed) return; // the end of a long-press or swipe, not a tap
    call('open_web', { url }).catch((e) => (error = (e as { message?: string })?.message ?? "Couldn't open it."));
  }

  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  // A long-press or swipe happened: the click that follows isn't a tap.
  let pressed = false;

  // Long-press (or right-click) a message to react.
  function pressStart(m: Message) {
    pressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressed = true;
      gesture = null; // reacting now, not swiping
      reacting = m;
      navigator.vibrate?.(15);
    }, 420);
  }
  function pressEnd() {
    clearTimeout(pressTimer);
  }

  // Swipe a bubble toward the middle to reply: it follows the finger up to
  // SWIPE_MAX, past SWIPE_AT a buzz says letting go will reply. Only a
  // mostly sideways drag counts; anything else is the list scrolling (the
  // bubbles are touch-action: pan-y, so the browser keeps vertical drags).
  const SWIPE_MAX = 64;
  const SWIPE_AT = 48;
  let swipe = $state<{ id: string; dx: number } | null>(null);
  let gesture: { m: Message; pointer: number; x: number; y: number; dir: number; engaged: boolean; buzzed: boolean } | null =
    null;
  // Starting this close to the left edge is Android's back gesture, not a swipe.
  const EDGE = 24;
  function down(e: PointerEvent, m: Message) {
    pressed = false;
    gesture = null;
    if (m.state !== 'sent' || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    pressStart(m);
    const dir = e.clientX < EDGE ? 0 : m.outgoing ? -1 : 1;
    gesture = { m, pointer: e.pointerId, x: e.clientX, y: e.clientY, dir, engaged: false, buzzed: false };
  }
  function leave() {
    pressEnd();
    if (gesture && !gesture.engaged) gesture = null;
  }
  function move(e: PointerEvent) {
    const g = gesture;
    if (!g || e.pointerId !== g.pointer) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.engaged) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      pressEnd(); // moving: not a long-press
      if (dx * g.dir <= 0 || Math.abs(dx) < Math.abs(dy) * 1.5) {
        gesture = null;
        return;
      }
      g.engaged = true;
      pressed = true;
      try {
        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      } catch {
        // The pointer's gone already; the swipe just ends early.
      }
    }
    const pull = Math.max(0, Math.min(SWIPE_MAX, dx * g.dir));
    if (pull >= SWIPE_AT && !g.buzzed) navigator.vibrate?.(10);
    g.buzzed = pull >= SWIPE_AT;
    swipe = { id: g.m.id, dx: pull * g.dir };
  }
  function release(e: PointerEvent) {
    pressEnd();
    const g = gesture;
    gesture = null;
    if (g?.engaged && e.type === 'pointerup' && g.buzzed) startReply(g.m);
    swipe = null;
    // The click that follows a long-press or swipe has been ignored by now.
    if (pressed) setTimeout(() => (pressed = false), 0);
  }

  onDestroy(() => {
    alive = false;
    clearTimeout(pressTimer);
    clearTimeout(flashTimer);
    clearTimeout(cardTimer);
    // Uploaded for a send that won't happen now (a send under way finishes).
    discard(tray.filter((t) => !progress[t.chat]));
  });

  async function react(m: Message, emoji: string) {
    reacting = null;
    const updated = await call('react', { message: m.id, emoji });
    messages = messages.map((x) => (x.id === m.id ? { ...x, reactions: updated.reactions } : x));
  }
  const channel = $derived(chat.kind === 'channel');
  // Who a message is from, for a task's note: their name in a DM.
  const fromName = (m: Message) => (chat.kind === 'dm' ? chatName(chat).replace(/^@/, '') : m.sender_handle);

  function time(ms: number) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function dayLabel(ms: number) {
    const date = new Date(ms);
    const today = new Date();
    if (date.toDateString() === today.toDateString()) return 'Today';
    const yesterday = new Date(today.getTime() - 86_400_000);
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return date.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
  }

  function mentionsMe(m: Message) {
    return !m.outgoing && m.mentions.some((h) => h.toLowerCase() === me.toLowerCase());
  }

  // Keep the newest message in view while you're at the bottom: when one
  // arrives, and when the list gets shorter (the keyboard opening, the
  // composer growing, a link card appearing). Scrolled up reading older
  // messages, stay put and offer a way back down instead.
  let atBottom = true;
  let unseen = $state(0);
  let seenCount = 0;
  let seenChat = '';
  function nearBottom() {
    return !list || list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  }
  function toBottom(smooth = false) {
    list?.scrollTo({ top: list.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    atBottom = true;
    unseen = 0;
  }
  function onScroll() {
    atBottom = nearBottom();
    if (atBottom) unseen = 0;
  }
  $effect(() => {
    const count = messages.length;
    const id = chat.id;
    tick().then(() => {
      const opened = id !== seenChat;
      const added = opened ? 0 : count - seenCount;
      seenChat = id;
      seenCount = count;
      if (opened || atBottom || messages.at(-1)?.outgoing) toBottom();
      else if (added > 0) unseen += added;
    });
  });
  $effect(() => {
    if (!list) return;
    const el = list;
    const observer = new ResizeObserver(() => {
      if (atBottom) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // "I'm typing" at most every 4 s while there's text and it's being
  // edited; the others' dots last 6 s after the last one. Never when the
  // setting is off.
  let typedAt = 0;
  let typedChat = '';
  function typed() {
    if (!text.trim() || !showTyping()) return;
    const now = Date.now();
    if (typedChat === chat.id && now - typedAt < 4000) return;
    typedAt = now;
    typedChat = chat.id;
    call('typing', { chat: chat.id }).catch(() => {});
  }
  $effect(() => {
    // Dots appearing at the bottom: keep them in view if you're there.
    if (typingName && atBottom) tick().then(() => toBottom());
  });

  async function send(event: SubmitEvent) {
    event.preventDefault();
    if (busy || loadingTray > 0) return;
    if (shown.length) return sendPhotos();
    const body = text.trim();
    if (!body) return;
    error = '';
    const chatId = chat.id;
    const replyId = replying?.id ?? null;
    typedAt = 0; // their dots went with the message: typing again shows at once
    const link = card && body.includes(card.url) ? card : null;
    text = '';
    try {
      const sent = await call('send', { chat: chatId, text: body, link, reply_to: replyId });
      if (!alive || chat.id !== chatId) return;
      onsent(sent);
      if (replying?.id === replyId) replying = null;
      dropped = new Set();
    } catch (e) {
      if (!alive || chat.id !== chatId) return;
      if (!text.trim()) text = body;
      error = (e as { message?: string })?.message ?? "Couldn't send.";
    }
  }

  // The tray's photos as one message, the text as their caption. They've
  // been uploading since they were picked (`upload`); this waits for the
  // rest. One that fails is marked, the others stay uploaded, and sending
  // again tries only what's left. The chat and quote are fixed here: if
  // you go to another chat meanwhile, this still goes to this one, and
  // leaves the other's composer alone.
  async function sendPhotos() {
    typedAt = 0; // as with a text: their dots go with the message
    const chatId = chat.id;
    const replyId = replying?.id ?? null;
    const caption = text.trim();
    const items = tray.filter((t) => t.chat === chatId);
    const here = () => alive && chat.id === chatId;
    error = '';
    progress[chatId] = { done: 0, total: items.length };
    const uploadAll = async () => {
      progress[chatId] = { done: 0, total: items.length };
      let done = 0;
      return Promise.all(
        items.map(async (item) => {
          item.failed = false;
          try {
            // One already under way may have been started with no signal.
            const id = await (uploads.has(item.id) ? upload(item).catch(() => upload(item)) : upload(item));
            progress[chatId] = { done: ++done, total: items.length };
            return id;
          } catch {
            item.failed = true;
            return null;
          }
        }),
      );
    };
    let staged = await uploadAll();
    const failed = staged.filter((id) => id === null).length;
    try {
      if (failed) {
        if (here()) {
          error =
            failed === 1
              ? "A photo didn't upload (marked). Send again to retry it."
              : `${failed} photos didn't upload (marked). Send again to retry them.`;
        } else {
          discard(items);
        }
        return;
      }
      const post = () =>
        call('send_photos', { chat: chatId, staged: staged as string[], caption, reply_to: replyId });
      const sent = await post().catch(async (e) => {
        // The browser app restarted since: it has let go of them.
        if (!/need uploading again/.test((e as { message?: string })?.message ?? '')) throw e;
        for (const { id } of items) uploads.delete(id);
        staged = await uploadAll();
        if (staged.includes(null)) throw e;
        return post();
      });
      for (const { id } of items) uploads.delete(id); // the message's now
      tray = tray.filter((t) => !items.includes(t));
      if (!here()) return;
      onsent(sent);
      if (text.trim() === caption) text = '';
      if (replying?.id === replyId) replying = null;
      trayNote = '';
    } catch (e) {
      if (here()) error = (e as { message?: string })?.message ?? "Couldn't send the photos.";
      else discard(items);
    } finally {
      delete progress[chatId];
    }
  }

  $effect(() => {
    if (!draft || draft.chat !== chat.id) return;
    const d = draft;
    untrack(() => {
      if (d.text) text = text.trim() ? `${text}\n${d.text}` : d.text;
      if (d.note) error = d.note;
      ondraft();
      loadShared(d.chat, d.photos);
    });
  });

  /** One at a time, so only one photo's bytes are in flight at once. */
  async function loadShared(chatId: string, paths: string[]) {
    const kept = paths.slice(0, room(chatId, paths.length));
    // Read the rest anyway: Rust deletes each shared copy once it's read.
    for (const path of paths.slice(kept.length)) sharedPhoto(path).catch(() => {});
    loadingTray += kept.length;
    for (const path of kept) {
      try {
        const item = { ...(await sharedPhoto(path)), chat: chatId };
        if (alive) {
          tray = [...tray, item];
          early(item);
        }
        if (alive && item.big) trayNote = bigGifNote;
      } catch (e) {
        if (alive) error = (e as { message?: string })?.message ?? "Couldn't open a shared photo.";
      } finally {
        loadingTray -= 1;
      }
    }
  }

  async function retry(m: Message) {
    if (m.state === 'failed') await call('retry', { message: m.id });
  }
</script>

<header class="bar">
  <button class="iconbtn" onclick={onback} aria-label="Back to chats"><Icon name="back" /></button>
  <button class="who" onclick={oninfo} aria-label="Chat settings">
    {#if channel}
      <span class="badge"><Icon name="hash" size={18} /></span>
    {:else}
      <span class="av small">{chatName(chat).replace('@', '').slice(0, 1).toUpperCase()}</span>
    {/if}
    <span class="names">
      <h1>{channel ? `# ${chat.title}` : chatName(chat)}</h1>
      <span class="sub">
        <Icon name="lock" size={12} />
        {#if channel}{spaceTitle ?? 'Space'}{:else}Encrypted{chat.peer_handle ? ` · @${chat.peer_handle}` : ''}{/if}
      </span>
    </span>
  </button>
  <button class="iconbtn" onclick={oninfo} aria-label="Notifications for this chat">
    <Icon name={chat.notify === 'all' ? 'bell' : 'bell-off'} />
  </button>
</header>

<div class="convo" bind:this={list} onscroll={onScroll}>
  {#each messages as m, i (m.id)}
    {#if i === 0 || dayLabel(m.sent_at) !== dayLabel(messages[i - 1].sent_at)}
      <span class="day">{dayLabel(m.sent_at)}</span>
    {/if}
    <div class="line" class:me={m.outgoing} class:flash={flashing === m.id} data-id={m.id}>
      {#if swipe?.id === m.id}
        <span class="reveal" style:opacity={Math.min(1, Math.abs(swipe.dx) / SWIPE_AT)}><Icon name="reply" size={18} /></span>
      {/if}
      <button
        class="msg {m.state}"
        class:mentioned={mentionsMe(m)}
        class:has-photo={photosOf(m).length > 0}
        class:swiping={swipe?.id === m.id}
        style:transform={swipe?.id === m.id ? `translateX(${swipe.dx}px)` : undefined}
        onpointerdown={(e) => down(e, m)}
        onpointermove={move}
        onpointerup={release}
        onpointerleave={leave}
        onpointercancel={release}
        oncontextmenu={(e) => {
          e.preventDefault();
          if (m.state === 'sent') reacting = m;
        }}
        onclick={(e) => {
          if (pressed) return;
          if (m.state === 'failed') retry(m);
          else if (photosOf(m).length) {
            // Which photo of several: the tile tapped.
            const tile = (e.target as Element).closest<HTMLElement>('[data-index]');
            onphoto(m, Number(tile?.dataset.index ?? 0));
          }
        }}
        aria-label={m.state === 'failed' ? `Not sent: ${m.body}. Tap to retry.` : undefined}
      >
        {#if channel && !m.outgoing && (i === 0 || messages[i - 1].sender_handle !== m.sender_handle || messages[i - 1].outgoing)}
          <span class="sender">{m.sender_handle}</span>
        {/if}
        {#if m.reply_to && m.reply_preview}
          {#if m.reply_found}
            <span
              class="quote"
              class:yours={m.reply_preview.sender.toLowerCase() === me.toLowerCase()}
              role="button"
              tabindex="0"
              aria-label="Quoting {personName(m.reply_preview.sender, me, chat)}: {m.reply_preview.text}. Show the message."
              onclick={(e) => jumpTo(e, m.reply_to!)}
              onkeydown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' || e.key === ' ') jumpTo(e, m.reply_to!);
              }}
            >
              <b>{personName(m.reply_preview.sender, me, chat)}</b>
              <span class="qt">{m.reply_preview.text}</span>
            </span>
          {:else}
            <!-- Not on this phone: only the sender's word for what it said. -->
            <span class="quote unverified">
              <b>{personName(m.reply_preview.sender, me, chat)} · not on this device</b>
              <span class="qt">{m.reply_preview.text}</span>
            </span>
          {/if}
        {/if}
        {#if photosOf(m).length}<PhotoBubble message={m} />{/if}
        {#if m.body}
          <span class="body">
            {#each bodyParts(m.body) as part, j (j)}
              {#if part.url}<span
                  class="url"
                  role="link"
                  tabindex="0"
                  onclick={(e) => openWeb(e, part.url!)}
                  onkeydown={(e) => e.key === 'Enter' && openWeb(e, part.url!)}
                  onpointerdown={(e) => e.stopPropagation()}>{part.text}</span
                >{:else if part.mention}<span class="mention">{part.text}</span>{:else}{part.text}{/if}
            {/each}
          </span>
        {/if}
        {#if m.link}
          <span
            class="card"
            role="link"
            tabindex="0"
            onclick={(e) => openWeb(e, m.link!.url)}
            onkeydown={(e) => e.key === 'Enter' && openWeb(e, m.link!.url)}
          >
            {#if m.link.image}<img src="data:image/jpeg;base64,{m.link.image}" alt="" />{/if}
            <span class="card-text">
              {#if m.link.site}<span class="site">{m.link.site}</span>{/if}
              {#if m.link.title}<span class="title">{m.link.title}</span>{/if}
              {#if m.link.description}<span class="desc">{m.link.description}</span>{/if}
            </span>
          </span>
        {/if}
        <span class="t">
          {#if m.outgoing && m.state === 'pending'}
            Sending <Icon name="clock" size={12} />
          {:else if m.outgoing && m.state === 'failed'}
            Didn't send · Tap to retry <Icon name="refresh" size={12} />
          {:else}
            {time(m.sent_at)}
            {#if m.outgoing}
              <span class="mark" role="img" aria-label={m.delivered ? 'Delivered' : 'Sent'}>
                <Icon name={m.delivered ? 'check2' : 'check'} />
              </span>
            {/if}
          {/if}
        </span>
      </button>
    </div>
    {#if m.reactions.length}
      <div class="reactions" class:me={m.outgoing}>
        {#each m.reactions as r (r.emoji)}
          <button
            class="chip"
            class:mine={r.handles.some((h) => h.toLowerCase() === me.toLowerCase())}
            onclick={() => react(m, r.emoji)}
            aria-label="{r.emoji} from {r.handles.join(', ')}"
          >{r.emoji}{#if r.handles.length > 1}<span>{r.handles.length}</span>{/if}</button>
        {/each}
      </div>
    {/if}
    {#if !m.outgoing}<ActionChips message={m} from={fromName(m)} />{/if}
  {/each}
  {#if typingName}
    <div class="line typing-line" role="status">
      <span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="typing-word">{typingName} is typing…</span>
    </div>
  {/if}
  {#if messages.length === 0 && !typingName}
    <p class="fine start">
      {channel ? `This is the start of #${chat.title}.` : `Say hi to ${chatName(chat)}.`} Only people in it can read it.
    </p>
  {/if}
</div>

{#if reacting}
  <ReactionBar
    mine={reacting.reactions.filter((r) => r.handles.some((h) => h.toLowerCase() === me.toLowerCase())).map((r) => r.emoji)}
    onpick={(emoji) => reacting && react(reacting, emoji)}
    onreply={() => reacting && startReply(reacting)}
    onclose={() => (reacting = null)}
    actions={pressActions(reacting, fromName(reacting))}
  />
{/if}
<ActionFlow />

{#if unseen > 0}
  <div class="newer-wrap">
    <button type="button" class="newer" onclick={() => toBottom(true)}>
      {unseen === 1 ? '1 new message' : `${unseen} new messages`}
    </button>
  </div>
{/if}

<form class="composer" onsubmit={send}>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  {#if progress[chat.id]}
    {@const p = progress[chat.id]}
    <p class="fine" role="status">
      {#if p.done < p.total}
        Uploading {p.total === 1 ? 'the photo' : `${p.done + 1} of ${p.total}`}…
      {:else}
        Sending…
      {/if}
    </p>
  {/if}
  {#if replying}
    <div class="quotebar">
      <span class="q">
        <b>Replying to {replying.outgoing ? 'yourself' : personName(replying.sender_handle, me, chat)}</b>
        <span>{quoteOf(replying).text}</span>
      </span>
      <button type="button" class="drop" onclick={() => (replying = null)} aria-label="Don't reply"><Icon name="close" size={16} /></button>
    </div>
  {/if}
  {#if loadingTray > 0}<p class="fine" role="status">Getting the photos ready…</p>{/if}
  {#if shown.length}
    <div class="tray" aria-label="Photos to send">
      {#each shown as p, i (p.id)}
        <span class="th" class:failed={p.failed}>
          <img src={p.url} alt={p.failed ? `Photo ${i + 1}, didn't upload` : `${p.gif ? 'GIF' : 'Photo'} ${i + 1}`} />
          {#if p.gif}<span class="gif" aria-hidden="true">GIF</span>{/if}
          {#if p.failed}<span class="bad" aria-hidden="true"><Icon name="alert" /></span>{/if}
          <button type="button" class="x" onclick={() => unpick(p)} disabled={busy} aria-label="Remove photo {i + 1}">
            <Icon name="close" size={12} />
          </button>
        </span>
      {/each}
      {#if shown.length < MAX_PHOTOS}
        <button type="button" class="add" onclick={() => picker?.click()} disabled={busy} aria-label="Add photos">
          <Icon name="plus" />
        </button>
      {/if}
    </div>
    <p class="traynote" role="status">
      {shown.length === 1 ? '1 photo · add a caption below' : `${shown.length} photos · they'll send together`}
      {#if trayNote}<br />{trayNote}{/if}
    </p>
  {/if}
  {#if card || cardLoading}
    <div class="draft-card">
      {#if card?.image}<img src="data:image/jpeg;base64,{card.image}" alt="" />{/if}
      <span class="card-text">
        {#if card}
          {#if card.site}<span class="site">{card.site}</span>{/if}
          <span class="title">{card.title ?? card.url}</span>
        {:else}
          <span class="site">Loading preview…</span>
        {/if}
      </span>
      <button type="button" class="drop" onclick={dropCard} aria-label="Send without the preview"><Icon name="close" size={16} /></button>
    </div>
  {/if}
  <div class="fields">
    <button
      type="button"
      class="round"
      onclick={() => picker?.click()}
      aria-label="Add photos"
      disabled={busy || shown.length >= MAX_PHOTOS}
    >
      <Icon name="image" />
    </button>
    <input bind:this={picker} type="file" accept="image/*" multiple hidden onchange={pick} />
    <textarea
      bind:this={field}
      bind:value={text}
      disabled={busy}
      rows="1"
      placeholder={shown.length ? 'Add a caption' : `Message ${channel ? `#${chat.title}` : chatName(chat)}`}
      aria-label="Message"
      oninput={typed}
      onpaste={paste}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) {
          e.preventDefault();
          (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
        }
      }}
    ></textarea>
    <button class="round send" type="submit" disabled={(!text.trim() && !shown.length) || busy || loadingTray > 0} aria-label="Send">
      <Icon name="send" />
    </button>
  </div>
</form>

<style>
  .url {
    text-decoration: underline;
    text-underline-offset: 2px;
    word-break: break-all;
    cursor: pointer;
  }
  .card,
  .draft-card {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 12px;
    background: var(--paper);
    border: 1px solid var(--line-soft);
    color: var(--ink);
    text-align: left;
    margin: 6px 0 2px;
    max-width: 320px;
    cursor: pointer;
  }
  .card img {
    width: 100%;
    max-height: 180px;
    object-fit: cover;
    display: block;
  }
  .card-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 10px;
    min-width: 0;
  }
  .card .site,
  .draft-card .site {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--ink-subtle);
  }
  .card .title,
  .draft-card .title {
    font-weight: 700;
    font-size: 0.9rem;
    line-height: 1.25;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .card .desc {
    font-size: 0.8rem;
    color: var(--ink-soft);
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .draft-card {
    flex-direction: row;
    align-items: center;
    max-width: none;
    margin: 0 0 8px;
    cursor: default;
  }
  .draft-card img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    flex: none;
  }
  .draft-card .card-text {
    flex: 1;
  }
  .drop {
    flex: none;
    width: 36px;
    height: 36px;
    margin-right: 4px;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--ink-soft);
    display: grid;
    place-items: center;
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 8px 10px;
    border-bottom: 1px solid var(--line-soft);
  }
  .iconbtn {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 0;
    background: none;
    color: var(--ink-soft);
    display: grid;
    place-items: center;
    flex: none;
  }
  .who {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    padding: 0;
  }
  .names {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .av.small {
    width: 32px;
    height: 32px;
    font-size: 0.8rem;
    background: var(--coll-plum-soft);
    color: var(--coll-plum);
  }
  .badge {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: var(--teal-soft);
    color: var(--teal);
  }
  .names h1 {
    margin: 0;
    font-size: 1.125rem;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub {
    display: flex;
    gap: 4px;
    align-items: center;
    font-size: 0.8125rem;
    font-weight: 650;
    color: var(--success);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .convo {
    /* A swiped bubble mustn't make the list scroll sideways. */
    overflow-x: hidden;
    flex: 1;
    /* Without this a flex child grows to fit its messages instead of
       scrolling, and pushes the composer off the screen. */
    min-height: 0;
    overflow-y: auto;
    padding: 8px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overscroll-behavior: contain;
  }
  .day {
    align-self: center;
    font: 700 0.8125rem/1 var(--font-ui);
    color: var(--ink-subtle);
    background: var(--line-soft);
    padding: 6px 12px;
    border-radius: 999px;
    margin: 6px 0;
  }
  .line {
    position: relative;
    display: flex;
  }
  .reveal {
    position: absolute;
    left: 4px;
    top: 50%;
    margin-top: -17px;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--teal-soft);
    color: var(--teal);
  }
  .me .reveal {
    left: auto;
    right: 4px;
  }
  .flash .msg {
    outline: 3px solid var(--mark);
    outline-offset: 2px;
  }
  .quote {
    display: flex;
    flex-direction: column;
    margin: 2px 0 6px;
    padding: 6px 10px;
    border-radius: 10px;
    border-left: 3px solid var(--coll-plum);
    background: var(--coll-plum-soft);
    font-size: 0.875rem;
    line-height: 1.3;
    font-weight: 600;
    cursor: pointer;
    min-width: 0;
  }
  .quote b {
    font-size: 0.75rem;
    font-weight: 800;
    color: var(--coll-plum);
  }
  .quote .qt {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  /* Quoting you, in their bubble: your colour. */
  .quote.yours {
    border-left-color: var(--teal);
    background: var(--teal-soft);
  }
  .quote.yours b {
    color: var(--teal-strong);
  }
  .me .msg .quote {
    border-left-color: var(--me-ink);
    background: rgb(255 255 255 / 0.16);
    color: var(--me-ink);
  }
  .me .msg .quote b {
    color: var(--me-ink);
    opacity: 0.9;
  }
  /* The sender's word only: muted, a dashed edge, nothing to tap. */
  .quote.unverified {
    cursor: default;
    opacity: 0.75;
    border-left-style: dashed;
    font-style: italic;
  }
  .me .msg.failed .quote {
    border-left-color: var(--coll-plum);
    background: var(--coll-plum-soft);
    color: var(--ink);
  }
  .me .msg.failed .quote b {
    color: var(--coll-plum);
  }
  /* As wide as the photos, not as the quoted text. */
  .msg.has-photo .quote {
    margin: 2px 2px 4px;
    width: calc(min(240px, 62vw) - 4px);
    box-sizing: border-box;
  }
  .quotebar {
    display: flex;
    gap: 10px;
    align-items: center;
    padding: 6px 4px 6px 12px;
    border-radius: 14px;
    background: var(--card);
    border: 1px solid var(--line);
    font-size: 0.875rem;
    min-width: 0;
  }
  .quotebar .q {
    flex: 1;
    min-width: 0;
    border-left: 3px solid var(--coll-plum);
    padding-left: 10px;
  }
  .quotebar .q b {
    display: block;
    font-size: 0.75rem;
    color: var(--coll-plum);
  }
  .quotebar .q span {
    display: block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--ink-soft);
    font-weight: 600;
  }
  .tray {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    min-width: 0;
    /* Room for the ✕ buttons' targets, which reach past the thumbnails. */
    padding: 8px 8px 2px 0;
    margin-top: -6px;
  }
  /* Not overflow: hidden, which would clip the ✕'s target: the image is rounded instead. */
  .th {
    position: relative;
    flex: none;
    width: 72px;
    height: 72px;
    border-radius: 14px;
    background: var(--line-soft);
  }
  .th img {
    border-radius: 14px;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .th .gif {
    position: absolute;
    right: 4px;
    bottom: 4px;
    padding: 0 4px;
    border-radius: 4px;
    background: rgb(17 22 29 / 0.6);
    color: #fff;
    font: 800 0.625rem/1.4 var(--font-ui);
    pointer-events: none;
  }
  .th.failed {
    outline: 2px solid var(--danger);
    outline-offset: -2px;
  }
  .th .bad {
    position: absolute;
    left: 4px;
    bottom: 4px;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--card);
    color: var(--danger);
  }
  .th .x {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgb(17 22 29 / 0.65);
    color: #fff;
    display: grid;
    place-items: center;
  }
  /* A 44px target around the small circle. */
  .th .x::before {
    content: '';
    position: absolute;
    inset: -11px;
  }
  /* app.css sizes every icon 22px; this one sits in a 22px circle. */
  .th .x :global(svg.i) {
    width: 12px;
    height: 12px;
    stroke-width: 2.6;
  }
  .tray .add {
    flex: none;
    width: 72px;
    height: 72px;
    border-radius: 14px;
    border: 1.5px dashed var(--box-line);
    background: none;
    display: grid;
    place-items: center;
    color: var(--ink-subtle);
  }
  .traynote {
    margin: -2px 4px 0;
    font: 650 0.8125rem/1.3 var(--font-ui);
    color: var(--ink-subtle);
  }
  .line.me {
    justify-content: flex-end;
  }
  .msg {
    max-width: var(--bubble-max, 78%);
    padding: 9px 13px 7px;
    border-radius: 18px;
    border-bottom-left-radius: 6px;
    background: var(--card);
    border: 1px solid var(--edge);
    box-shadow: 0 1px 2px rgb(17 22 29 / 0.08);
    color: var(--ink);
    font: 550 1.0625rem/1.45 var(--font-ui);
    text-align: left;
    display: flex;
    flex-direction: column;
    cursor: default;
    /* Vertical drags scroll the list; sideways ones are a swipe to reply. */
    touch-action: pan-y;
    transition: transform 0.18s ease-out;
  }
  .msg.swiping {
    transition: none;
  }
  .msg {
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  .reactions {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: -2px 0 2px 8px;
  }
  .reactions.me {
    justify-content: flex-end;
    margin: -2px 8px 2px 0;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-height: 1.75rem;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--card);
    font: 600 0.9rem/1 var(--font-ui);
    color: var(--ink-soft);
  }
  .chip span {
    font-size: 0.74rem;
  }
  .chip.mine {
    border-color: var(--teal);
    background: var(--teal-soft);
    color: var(--teal-strong);
  }
  .msg.has-photo {
    padding: 4px 4px 6px;
    cursor: pointer;
  }
  .msg.has-photo .body,
  .msg.has-photo .sender {
    padding: 4px 8px 0;
  }
  .msg.has-photo .t {
    padding: 0 8px;
  }
  .msg.mentioned {
    border-color: var(--teal);
    box-shadow: inset 3px 0 0 var(--teal);
  }
  .sender {
    font: 800 0.8125rem/1.3 var(--font-ui);
    color: var(--coll-plum);
  }
  .body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .mention {
    background: var(--mark);
    color: var(--teal-strong);
    border-radius: 6px;
    padding: 0 3px;
    font-weight: 700;
  }
  .me .mention {
    background: rgba(255, 255, 255, 0.22);
    color: inherit;
  }
  .t {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 3px;
    font-size: 0.8125rem;
    font-weight: 650;
    color: var(--ink-subtle);
    margin-top: 3px;
  }
  .me .msg {
    background: var(--me-bg);
    color: var(--me-ink);
    border-color: transparent;
    box-shadow: none;
    border-radius: 18px;
    border-bottom-right-radius: 6px;
  }
  .me .msg .t {
    color: var(--me-ink);
    opacity: 0.85;
  }
  .me .msg.pending {
    opacity: 0.6;
  }
  .me .msg.failed {
    background: var(--card);
    color: var(--ink);
    border: 1.5px solid var(--danger);
    cursor: pointer;
    opacity: 1;
  }
  .me .msg.failed .t {
    color: var(--danger);
  }
  .start {
    margin: auto 20px;
  }
  .mark {
    display: inline-flex;
  }
  /* app.css sizes every icon 22px; the ✓ and ✓✓ sit in the time line
     (the mockup's 13–14px). */
  .mark :global(svg.i) {
    width: 14px;
    height: 14px;
    stroke-width: 2.2;
  }
  .typing-line {
    align-items: center;
    gap: 8px;
  }
  .typing {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    padding: 12px 14px;
    border-radius: 18px;
    border-bottom-left-radius: 6px;
    background: var(--card);
    border: 1px solid var(--edge);
    box-shadow: 0 1px 2px rgb(17 22 29 / 0.08);
  }
  .typing i {
    display: block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--ink-subtle);
    animation: typing-blink 1.2s infinite;
  }
  .typing i:nth-child(2) {
    animation-delay: 0.2s;
  }
  .typing i:nth-child(3) {
    animation-delay: 0.4s;
  }
  @keyframes typing-blink {
    0%,
    60%,
    100% {
      opacity: 0.3;
      transform: translateY(0);
    }
    30% {
      opacity: 1;
      transform: translateY(-2px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .typing i {
      animation: none;
      opacity: 0.6;
    }
  }
  .typing-word {
    font: 650 0.8125rem/1.2 var(--font-ui);
    color: var(--ink-subtle);
  }
  .newer-wrap {
    position: relative;
    height: 0;
    display: flex;
    justify-content: center;
  }
  .newer {
    position: absolute;
    bottom: 10px;
    min-height: 34px;
    padding: 0 14px;
    border-radius: 999px;
    border: 0;
    background: var(--teal);
    color: var(--on-teal);
    font: 700 0.8125rem/1 var(--font-ui);
    box-shadow: var(--shadow-md);
  }
  .composer {
    flex: none;
    /* Old WebViews report no inset: clear the gesture bar anyway. */
    padding: 8px 10px max(calc(10px + env(safe-area-inset-bottom, 0px)), 22px);
    display: grid;
    gap: 8px;
    border-top: 1px solid var(--line-soft);
    background: var(--paper);
  }
  .fields {
    display: flex;
    gap: 8px;
    align-items: flex-end;
  }
  textarea {
    flex: 1;
    /* field-sizing sizes the height to the text; an explicit width keeps the
       placeholder from widening it and squeezing the buttons. */
    width: 0;
    min-height: 44px;
    max-height: 140px;
    resize: none;
    field-sizing: content;
    border-radius: 22px;
    background: var(--card);
    border: 1px solid var(--line);
    padding: 11px 16px;
    font: 500 1.0625rem/1.35 var(--font-ui);
    color: var(--ink);
    outline: none;
    min-width: 0;
  }
  textarea:focus {
    border-color: var(--teal);
  }
  .round {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--ink-soft);
    flex: none;
  }
  .send {
    background: var(--teal);
    color: var(--on-teal);
    border: 0;
  }
  .send:disabled {
    opacity: 0.5;
  }
</style>
