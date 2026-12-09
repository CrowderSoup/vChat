<script lang="ts">
  // Design screen 12: something was shared to the plain vChat icon (not a
  // chat in the share sheet's top row), so ask which chat it goes to.
  import ChatList from './ChatList.svelte';
  import Icon from './Icon.svelte';
  import type { Chat, ChatSummary } from './backend.ts';

  let {
    summaries,
    spaces,
    me,
    text,
    photos,
    note,
    onpick,
    onnew,
    onclose,
  }: {
    summaries: ChatSummary[];
    spaces: Chat[];
    me: string;
    text: string;
    /** How many photos (loaded once a chat is picked). */
    photos: number;
    /** Why some photos didn't come along, if they didn't. */
    note: string;
    onpick: (chat: string) => void;
    onnew: () => void;
    onclose: () => void;
  } = $props();

  const what = $derived(
    photos
      ? `${photos === 1 ? '1 photo' : `${photos} photos`}${text ? ' and text' : ''}`
      : text,
  );
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<section class="sheet" aria-label="Send to">
  <div class="grab"></div>
  <div class="head">
    <h2>Send to…</h2>
    <button class="iconbtn" onclick={onclose} aria-label="Cancel"><Icon name="close" /></button>
  </div>
  <div class="what">
    {#if photos}<span class="icon"><Icon name="image" /></span>{/if}
    <span>{what}</span>
  </div>
  {#if note}<p class="note copper" role="status">{note}</p>{/if}
  <div class="list">
    <ChatList {summaries} {spaces} {me} onopen={onpick} {onnew} />
  </div>
</section>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 40;
  }
  .sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 45;
    max-height: 85vh;
    background: var(--paper);
    border-radius: 26px 26px 0 0;
    padding: 10px 16px 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: var(--shadow-lg);
  }
  .grab {
    flex: none;
    width: 40px;
    height: 4px;
    border-radius: 4px;
    background: var(--box-line);
    margin: 0 auto;
  }
  .head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
    font-size: 1.15rem;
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
  }
  .what {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 14px;
    background: var(--card);
    border: 1px solid var(--line-soft);
    color: var(--ink-soft);
    font-weight: 600;
  }
  .what .icon {
    width: 44px;
    height: 44px;
    border-radius: 8px;
    display: grid;
    place-items: center;
    flex: none;
    background: var(--teal-soft);
    color: var(--teal);
  }
  .what span:not(.icon) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .note {
    flex: none;
    margin: 0;
  }
  .list {
    overflow-y: auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    /* Old WebViews report no inset: clear the gesture bar anyway. */
    padding-bottom: max(calc(24px + env(safe-area-inset-bottom, 0px)), 30px);
  }
</style>
