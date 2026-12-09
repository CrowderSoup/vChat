<script lang="ts">
  // Design screens 5 (a DM) and 6 (a channel). Sending shows a clock (in the
  // outbox), then one check once the server has it; a failed message is
  // outlined in red, tap to retry. In a channel: who sent what, and
  // @mentions of you get a teal edge. Photos load (decrypt) when shown.
  import { tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import PhotoBubble from './PhotoBubble.svelte';
  import ReactionBar from './ReactionBar.svelte';
  import {
    bodyParts,
    call,
    cardFrom,
    chatName,
    firstUrl,
    preparePhoto,
    sharedPhoto,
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
    onback: () => void;
    onsent: (m: Message) => void;
    oninfo: () => void;
    onphoto: (m: Message) => void;
    /** Shared from another app: text for the composer, photos for the tray. */
    draft?: Draft | null;
    /** The draft was taken in. */
    ondraft?: () => void;
  } = $props();

  let text = $state('');
  let error = $state('');
  let uploading = $state(false);
  let list: HTMLElement | undefined = $state();
  let picker: HTMLInputElement | undefined = $state();
  let reacting = $state<Message | null>(null);
  // The link card for what's being typed: fetched by this device after a
  // pause, sent inside the encrypted message. ✕ drops it for that link.
  let card = $state<LinkPreview | null>(null);
  let cardUrl = $state<string | null>(null);
  let cardLoading = $state(false);
  let dropped = new Set<string>();
  let cardTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const url = firstUrl(text);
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
    call('open_web', { url }).catch((e) => (error = (e as { message?: string })?.message ?? "Couldn't open it."));
  }

  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let pressed = false;

  // Long-press (or right-click) a message to react.
  function pressStart(m: Message) {
    pressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressed = true;
      reacting = m;
      navigator.vibrate?.(15);
    }, 420);
  }
  function pressEnd() {
    clearTimeout(pressTimer);
  }

  async function react(m: Message, emoji: string) {
    reacting = null;
    const updated = await call('react', { message: m.id, emoji });
    messages = messages.map((x) => (x.id === m.id ? { ...x, reactions: updated.reactions } : x));
  }
  const channel = $derived(chat.kind === 'channel');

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

  async function send(event: SubmitEvent) {
    event.preventDefault();
    if (shown.length) return sendTray();
    const body = text.trim();
    if (!body) return;
    error = '';
    const link = card && body.includes(card.url) ? card : null;
    text = '';
    try {
      onsent(await call('send', { chat: chat.id, text: body, link }));
      dropped = new Set();
    } catch (e) {
      text = body;
      error = (e as { message?: string })?.message ?? "Couldn't send.";
    }
  }

  async function sendPhoto(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    error = '';
    uploading = true;
    try {
      const photo = await preparePhoto(file);
      const caption = text.trim();
      onsent(await call('send_photo', { chat: chat.id, caption, ...photo }));
      text = '';
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't send the photo.";
    } finally {
      uploading = false;
    }
  }

  // Photos shared into vChat, waiting to be sent (with the text as the
  // first one's caption). Kept per chat, so they don't follow you elsewhere.
  let tray = $state<(SharedImage & { chat: string })[]>([]);
  let loadingTray = $state(0);
  const shown = $derived(tray.filter((t) => t.chat === chat.id));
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
    loadingTray += paths.length;
    for (const path of paths) {
      try {
        tray = [...tray, { ...(await sharedPhoto(path)), chat: chatId }];
      } catch (e) {
        error = (e as { message?: string })?.message ?? "Couldn't open a shared photo.";
      } finally {
        loadingTray -= 1;
      }
    }
  }

  async function sendTray() {
    error = '';
    uploading = true;
    try {
      for (const item of shown) {
        const photo = await preparePhoto(item.file);
        onsent(await call('send_photo', { chat: chat.id, caption: text.trim(), ...photo }));
        text = '';
        tray = tray.filter((t) => t !== item);
      }
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't send the photo.";
    } finally {
      uploading = false;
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
    <div class="line" class:me={m.outgoing}>
      <button
        class="msg {m.state}"
        class:mentioned={mentionsMe(m)}
        class:has-photo={m.photo}
        onpointerdown={() => m.state === 'sent' && pressStart(m)}
        onpointerup={pressEnd}
        onpointerleave={pressEnd}
        onpointercancel={pressEnd}
        oncontextmenu={(e) => {
          e.preventDefault();
          if (m.state === 'sent') reacting = m;
        }}
        onclick={() => {
          if (pressed) return;
          if (m.state === 'failed') retry(m);
          else if (m.photo) onphoto(m);
        }}
        aria-label={m.state === 'failed' ? `Not sent: ${m.body}. Tap to retry.` : undefined}
      >
        {#if channel && !m.outgoing && (i === 0 || messages[i - 1].sender_handle !== m.sender_handle || messages[i - 1].outgoing)}
          <span class="sender">{m.sender_handle}</span>
        {/if}
        {#if m.photo}<PhotoBubble message={m} />{/if}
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
            {#if m.outgoing}<Icon name="check" size={12} />{/if}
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
  {/each}
  {#if messages.length === 0}
    <p class="fine start">
      {channel ? `This is the start of #${chat.title}.` : `Say hi to ${chatName(chat)}.`} Only people in it can read it.
    </p>
  {/if}
</div>

{#if reacting}
  <ReactionBar
    mine={reacting.reactions.filter((r) => r.handles.some((h) => h.toLowerCase() === me.toLowerCase())).map((r) => r.emoji)}
    onpick={(emoji) => reacting && react(reacting, emoji)}
    onclose={() => (reacting = null)}
  />
{/if}

{#if unseen > 0}
  <div class="newer-wrap">
    <button type="button" class="newer" onclick={() => toBottom(true)}>
      {unseen === 1 ? '1 new message' : `${unseen} new messages`}
    </button>
  </div>
{/if}

<form class="composer" onsubmit={send}>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  {#if uploading}<p class="fine">Encrypting and uploading the photo…</p>{/if}
  {#if loadingTray > 0}<p class="fine">Getting the shared photos ready…</p>{/if}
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
  {#if shown.length}
    <div class="tray" aria-label="Photos to send">
      {#each shown as item (item.id)}
        <span class="thumb">
          <img src={item.url} alt="" />
          <button type="button" class="drop" onclick={() => (tray = tray.filter((t) => t !== item))} aria-label="Don't send this photo" disabled={uploading}>
            <Icon name="close" size={14} />
          </button>
        </span>
      {/each}
    </div>
  {/if}
  <div class="fields">
    <button type="button" class="round" onclick={() => picker?.click()} aria-label="Send a photo" disabled={uploading}>
      <Icon name="image" />
    </button>
    <input bind:this={picker} type="file" accept="image/*" hidden onchange={sendPhoto} />
    <textarea
      bind:value={text}
      rows="1"
      placeholder="Message {channel ? `#${chat.title}` : chatName(chat)}"
      aria-label="Message"
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) {
          e.preventDefault();
          (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
        }
      }}
    ></textarea>
    <button class="round send" type="submit" disabled={uploading || loadingTray > 0 || (!text.trim() && !shown.length)} aria-label="Send"><Icon name="send" /></button>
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
    display: flex;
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
  .tray {
    display: flex;
    gap: 8px;
    overflow-x: auto;
  }
  .thumb {
    position: relative;
    flex: none;
    width: 72px;
    height: 72px;
    border-radius: 12px;
    overflow: hidden;
    border: 1px solid var(--line-soft);
    background: var(--card);
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .thumb .drop {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 26px;
    height: 26px;
    margin: 0;
    background: var(--paper);
    box-shadow: var(--shadow-sm);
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
