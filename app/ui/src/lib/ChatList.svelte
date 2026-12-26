<script lang="ts">
  // Design screen 3: each space with its channels, then direct messages.
  // Bold with a count when unread; a muted bell when notifications are down;
  // "typing…" in teal while someone there is.
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';
  import { chatName, photoLabel, when, type Chat, type ChatSummary } from './backend.ts';

  let {
    summaries,
    spaces,
    me,
    typing = {},
    waiting = false,
    onopen,
    onnew,
  }: {
    summaries: ChatSummary[];
    spaces: Chat[];
    /** Chat id → who's typing there. */
    typing?: Record<string, string>;
    /** This device still has to be let in from another one. */
    waiting?: boolean;
    me: string;
    onopen: (chat: string) => void;
    onnew: () => void;
  } = $props();

  const dms = $derived(summaries.filter((s) => s.chat.kind !== 'channel'));
  const groups = $derived(
    spaces.map((space) => ({
      space,
      channels: summaries
        .filter((s) => s.chat.space === space.id)
        .sort((a, b) => (a.chat.title ?? '').localeCompare(b.chat.title ?? '')),
    })),
  );

  function preview(s: ChatSummary): string {
    if (!s.last) return s.chat.kind === 'channel' ? 'No messages yet' : 'Say hi';
    const body = s.last.kind === 'photo' ? `📷 ${s.last.body || photoLabel(s.last)}` : s.last.body;
    if (s.last.outgoing) return `You: ${body}`;
    return s.chat.kind === 'channel' ? `${s.last.sender_handle}: ${body}` : body;
  }
</script>

{#snippet row(s: ChatSummary)}
  <li>
    <button class="row" class:unread={s.unread > 0} onclick={() => onopen(s.chat.id)}>
      {#if s.chat.kind === 'channel'}
        <span class="badge"><Icon name="hash" /></span>
      {:else}
        <span class="av">{chatName(s.chat).replace('@', '').slice(0, 1).toUpperCase()}</span>
      {/if}
      <span class="text">
        <span class="title">
          {s.chat.kind === 'channel' ? s.chat.title : chatName(s.chat)}
          {#if s.chat.notify !== 'all'}<Icon name="bell-off" size={13} />{/if}
        </span>
        {#if typing[s.chat.id]}
          <span class="meta typing-meta" aria-label="{typing[s.chat.id]} is typing">typing…</span>
        {:else}
          <span class="meta">{preview(s)}</span>
        {/if}
      </span>
      <span class="side">
        {#if s.last}<span>{when(s.last.sent_at)}</span>{/if}
        {#if s.unread > 0}<span class="count" aria-label="{s.unread} unread">{s.unread}</span>{/if}
      </span>
    </button>
  </li>
{/snippet}

{#if summaries.length === 0 && spaces.length === 0 && waiting}
  <div class="empty">
    <div class="logo"><Logo size={54} /></div>
    <h2>Almost there</h2>
    <p>Your chats appear here once you approve this one. Earlier messages stay on your other device.</p>
  </div>
{:else if summaries.length === 0 && spaces.length === 0}
  <div class="empty">
    <div class="logo"><Logo size={54} /></div>
    <h2>No chats yet</h2>
    <p>Message someone by their handle, or make a space for the family, like “Household”.</p>
    <button class="btn" onclick={onnew}><Icon name="plus" size={18} />New</button>
  </div>
{:else}
  {#each groups as group (group.space.id)}
    <div class="section"><Icon name="people" size={13} /> {group.space.title}</div>
    <ul class="card">
      {#each group.channels as s (s.chat.id)}
        {@render row(s)}
      {/each}
    </ul>
  {/each}
  {#if dms.length > 0}
    <div class="section">Direct messages</div>
    <ul class="card">
      {#each dms as s (s.chat.id)}
        {@render row(s)}
      {/each}
    </ul>
  {/if}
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
  .row .title {
    display: flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row .title :global(svg) {
    color: var(--ink-subtle);
  }
  .row .meta {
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
  .row .meta.typing-meta {
    color: var(--teal);
    font-style: italic;
    font-weight: 700;
  }
  .badge {
    flex: none;
    width: 40px;
    height: 40px;
    border-radius: 12px;
    display: grid;
    place-items: center;
    background: var(--teal-soft);
    color: var(--teal);
  }
  .section {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .side {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 5px;
    font-size: 0.8125rem;
    color: var(--ink-subtle);
    font-weight: 600;
    flex: none;
  }
  .count {
    min-width: 1.375rem;
    padding: 0.2rem 0.4rem;
    border-radius: 999px;
    background: var(--teal);
    color: var(--on-teal);
    font: 800 0.75rem/1 var(--font-ui);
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
    display: grid;
    place-items: center;
    filter: drop-shadow(0 6px 10px rgb(15 118 110 / 0.22));
  }
  .lockline {
    display: flex;
    gap: 6px;
    justify-content: center;
    align-items: center;
    margin-top: 14px;
  }
</style>
