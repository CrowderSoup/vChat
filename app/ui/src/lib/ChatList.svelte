<script lang="ts">
  // Design screen 3: chats, newest first. Bold with a count when unread.
  import Icon from './Icon.svelte';
  import { chatName, when, type ChatSummary } from './backend.ts';

  let {
    summaries,
    me,
    onopen,
    onnew,
  }: { summaries: ChatSummary[]; me: string; onopen: (chat: string) => void; onnew: () => void } = $props();

  function preview(s: ChatSummary): string {
    if (!s.last) return 'No messages yet';
    const who = s.last.outgoing ? 'You: ' : '';
    return who + s.last.body;
  }
</script>

{#if summaries.length === 0}
  <div class="empty">
    <div class="logo"><Icon name="chat" size={32} /></div>
    <h2>No chats yet</h2>
    <p>Start one with someone's handle, like @{me === 'AveryQuinn' ? 'CrowderSoup' : 'AveryQuinn'}.</p>
    <button class="btn" onclick={onnew}><Icon name="plus" size={18} />New chat</button>
  </div>
{:else}
  <div class="section">Direct messages</div>
  <ul class="card">
    {#each summaries as s (s.chat.id)}
      <li>
        <button class="row" class:unread={s.unread > 0} onclick={() => onopen(s.chat.id)}>
          <span class="av">{chatName(s.chat).replace('@', '').slice(0, 1).toUpperCase()}</span>
          <span class="text">
            <span class="title">{chatName(s.chat)}</span>
            <span class="meta">{preview(s)}</span>
          </span>
          <span class="side">
            {#if s.last}<span>{when(s.last.sent_at)}</span>{/if}
            {#if s.unread > 0}<span class="count" aria-label="{s.unread} unread">{s.unread}</span>{/if}
          </span>
        </button>
      </li>
    {/each}
  </ul>
{/if}
<p class="fine lockline"><Icon name="lock" size={14} /> Everything here is end-to-end encrypted</p>

<style>
  ul.card {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  ul.card li + li {
    border-top: 1px solid var(--line-soft);
  }
  button.row {
    width: 100%;
    border: 0;
    background: none;
    text-align: left;
    cursor: pointer;
  }
  .row .meta {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row .title {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row.unread .title {
    font-weight: 800;
  }
  .row.unread .meta {
    color: var(--ink-soft);
    font-weight: 600;
  }
  .side {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 5px;
    font-size: 0.74rem;
    color: var(--ink-subtle);
    font-weight: 600;
    flex: none;
  }
  .count {
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--teal);
    color: var(--on-teal);
    font: 800 0.72rem/20px var(--font-ui);
    text-align: center;
  }
  .av {
    background: var(--coll-plum-soft);
    color: var(--coll-plum);
  }
  .empty {
    margin-top: 16vh;
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 10px;
    padding: 0 20px;
  }
  .empty h2 {
    margin: 6px 0 0;
    font-size: 1.2rem;
  }
  .empty p {
    margin: 0 0 8px;
    color: var(--ink-soft);
  }
  .empty .btn {
    width: auto;
    padding: 0 22px;
  }
  .logo {
    width: 60px;
    height: 60px;
    border-radius: 20px;
    background: var(--teal);
    color: var(--on-teal);
    display: grid;
    place-items: center;
    box-shadow: var(--shadow-md);
  }
  .lockline {
    display: flex;
    gap: 6px;
    justify-content: center;
    align-items: center;
    margin-top: 14px;
  }
</style>
