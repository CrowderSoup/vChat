<script lang="ts">
  // Design screens 5 (a DM) and 6 (a channel). Sending shows a clock (in the
  // outbox), then one check once the server has it; a failed message is
  // outlined in red, tap to retry. In a channel: who sent what, and
  // @mentions of you get a teal edge. Photos load (decrypt) when shown.
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  import PhotoBubble from './PhotoBubble.svelte';
  import ReactionBar from './ReactionBar.svelte';
  import { call, chatName, mentionParts, preparePhoto, type Chat, type Message } from './backend.ts';

  let {
    chat,
    messages,
    me,
    spaceTitle,
    onback,
    onsent,
    oninfo,
    onphoto,
  }: {
    chat: Chat;
    messages: Message[];
    me: string;
    spaceTitle: string | null;
    onback: () => void;
    onsent: (m: Message) => void;
    oninfo: () => void;
    onphoto: (m: Message) => void;
  } = $props();

  let text = $state('');
  let error = $state('');
  let uploading = $state(false);
  let list: HTMLElement | undefined = $state();
  let picker: HTMLInputElement | undefined = $state();
  let reacting = $state<Message | null>(null);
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

  // Keep the newest message in view.
  $effect(() => {
    void messages.length;
    tick().then(() => list?.scrollTo({ top: list.scrollHeight }));
  });

  async function send(event: SubmitEvent) {
    event.preventDefault();
    const body = text.trim();
    if (!body) return;
    error = '';
    text = '';
    try {
      onsent(await call('send', { chat: chat.id, text: body }));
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

<div class="convo" bind:this={list}>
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
            {#each mentionParts(m.body) as part, j (j)}
              {#if part.mention}<span class="mention">{part.text}</span>{:else}{part.text}{/if}
            {/each}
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

<form class="composer" onsubmit={send}>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  {#if uploading}<p class="fine">Encrypting and uploading the photo…</p>{/if}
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
    <button class="round send" type="submit" disabled={!text.trim()} aria-label="Send"><Icon name="send" /></button>
  </div>
</form>

<style>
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
    font-size: 1.05rem;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub {
    display: flex;
    gap: 4px;
    align-items: center;
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--success);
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
    font: 700 0.7rem/1 var(--font-ui);
    color: var(--ink-subtle);
    background: var(--line-soft);
    padding: 5px 10px;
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
    max-width: 78%;
    padding: 8px 12px 6px;
    border-radius: 18px;
    border-bottom-left-radius: 6px;
    background: var(--card);
    border: 1px solid var(--line);
    color: var(--ink);
    font: 500 0.95rem/1.4 var(--font-ui);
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
    height: 26px;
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
    font: 800 0.74rem/1.3 var(--font-ui);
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
    font-size: 0.68rem;
    font-weight: 600;
    color: var(--ink-subtle);
    margin-top: 2px;
  }
  .me .msg {
    background: var(--teal);
    color: var(--on-teal);
    border-color: transparent;
    border-radius: 18px;
    border-bottom-right-radius: 6px;
  }
  .me .msg .t {
    color: var(--on-teal);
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
    min-height: 44px;
    max-height: 140px;
    resize: none;
    field-sizing: content;
    border-radius: 22px;
    background: var(--card);
    border: 1px solid var(--line);
    padding: 11px 16px;
    font: 500 0.95rem/1.35 var(--font-ui);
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
