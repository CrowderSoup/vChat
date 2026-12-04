<script lang="ts">
  // Design screen 5: a DM. Sending shows a clock (in the outbox), then one
  // check once the server has it; a failed message is outlined in red, tap
  // to retry.
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { call, chatName, type Chat, type Message } from './backend.ts';

  let {
    chat,
    messages,
    onback,
    onsent,
  }: { chat: Chat; messages: Message[]; onback: () => void; onsent: (m: Message) => void } = $props();

  let text = $state('');
  let error = $state('');
  let list: HTMLElement | undefined = $state();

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

  async function retry(m: Message) {
    if (m.state === 'failed') await call('retry', { message: m.id });
  }
</script>

<header class="bar">
  <button class="iconbtn" onclick={onback} aria-label="Back to chats"><Icon name="back" /></button>
  <span class="av small">{chatName(chat).replace('@', '').slice(0, 1).toUpperCase()}</span>
  <span class="who">
    <h1>{chatName(chat)}</h1>
    <span class="sub"><Icon name="lock" size={12} /> Encrypted{chat.peer_handle ? ` · @${chat.peer_handle}` : ''}</span>
  </span>
</header>

<div class="convo" bind:this={list}>
  {#each messages as m, i (m.id)}
    {#if i === 0 || dayLabel(m.sent_at) !== dayLabel(messages[i - 1].sent_at)}
      <span class="day">{dayLabel(m.sent_at)}</span>
    {/if}
    <div class="line" class:me={m.outgoing}>
      <button
        class="msg {m.state}"
        disabled={m.state !== 'failed'}
        onclick={() => retry(m)}
        aria-label={m.state === 'failed' ? `Not sent: ${m.body}. Tap to retry.` : undefined}
      >
        <span class="body">{m.body}</span>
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
  {/each}
  {#if messages.length === 0}
    <p class="fine start">Say hi to {chatName(chat)}. Only the two of you can read this chat.</p>
  {/if}
</div>

<form class="composer" onsubmit={send}>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  <div class="fields">
    <textarea
      bind:value={text}
      rows="1"
      placeholder="Message {chatName(chat)}"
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
    gap: 10px;
    padding: 8px 12px 10px;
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
  .av.small {
    width: 32px;
    height: 32px;
    font-size: 0.8rem;
    background: var(--coll-plum-soft);
    color: var(--coll-plum);
  }
  .who {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .who h1 {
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
  .msg:disabled {
    opacity: 1;
  }
  .body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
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
    background: var(--teal);
    opacity: 0.6;
  }
  .me .msg.failed {
    background: var(--card);
    color: var(--ink);
    border: 1.5px solid var(--danger);
    cursor: pointer;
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
    border: 0;
    flex: none;
  }
  .send {
    background: var(--teal);
    color: var(--on-teal);
  }
  .send:disabled {
    opacity: 0.5;
  }
</style>
