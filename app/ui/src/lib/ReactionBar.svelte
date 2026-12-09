<script lang="ts">
  // Long-press a message: six quick reactions, or + for any emoji from the
  // phone's own emoji keyboard (skin tones and families included). Reply
  // sits above them (the same as swiping the bubble). With `actions` (design
  // screen 16) it's a card instead: the emoji on top, then Reply, Add task,
  // Add to calendar, Copy text as rows.
  import Icon from './Icon.svelte';
  import { firstEmoji, QUICK_REACTIONS } from './backend.ts';

  let {
    mine,
    onpick,
    onreply,
    onclose,
    actions = [],
  }: {
    mine: string[];
    onpick: (emoji: string) => void;
    onreply?: () => void;
    onclose: () => void;
    actions?: { label: string; icon: string; run: () => void }[];
  } = $props();
  const menu = $derived(actions.length > 0);

  let typing = $state(false);
  let typed = $state('');
  let field: HTMLInputElement | undefined = $state();

  function more() {
    typing = true;
    setTimeout(() => field?.focus(), 30);
  }

  function input() {
    const emoji = firstEmoji(typed);
    if (emoji) onpick(emoji);
    else if (typed.trim()) typed = ''; // letters: ignore, keep waiting for an emoji
  }
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<div class="float">
{#if onreply && !typing && !menu}
  <button class="action" onclick={onreply}><Icon name="reply" size={20} /><span>Reply</span></button>
{/if}
<div class="bar" class:menu role="dialog" aria-label="React">
  <div class="emojis">
  {#if typing}
    <input
      bind:this={field}
      bind:value={typed}
      oninput={input}
      class="any"
      placeholder="Pick any emoji"
      aria-label="Any emoji"
      autocomplete="off"
      autocorrect="off"
      spellcheck="false"
    />
    <button class="iconbtn" onclick={onclose} aria-label="Cancel"><Icon name="close" /></button>
  {:else}
    {#each QUICK_REACTIONS as emoji (emoji)}
      <button class="emoji" class:mine={mine.includes(emoji)} onclick={() => onpick(emoji)} aria-label="React {emoji}">{emoji}</button>
    {/each}
    <button class="more" onclick={more} aria-label="Any emoji"><Icon name="plus" size={20} /></button>
  {/if}
  </div>
  {#if menu && onreply && !typing}
    <button class="item" onclick={onreply}><Icon name="reply" />Reply</button>
  {/if}
  {#each actions as action (action.label)}
    <button class="item" onclick={() => (onclose(), action.run())}><Icon name={action.icon} />{action.label}</button>
  {/each}
</div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(0, 0, 0, 0.12);
  }
  .float {
    position: fixed;
    left: 50%;
    bottom: calc(max(calc(96px + env(safe-area-inset-bottom, 0px)), 108px) + var(--kb, 0px));
    transform: translateX(-50%);
    z-index: 45;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }
  .action {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 0 18px 0 14px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--card);
    box-shadow: var(--shadow-lg);
    color: var(--ink);
    font: 700 1rem/1 var(--font-ui);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 6px;
    border-radius: 999px;
    background: var(--card);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-lg);
    width: max-content;
    max-width: calc(100vw - 24px);
  }
  .emojis {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  /* With actions: a card, the emoji in a row on top (design screen 16). */
  .bar.menu {
    flex-direction: column;
    align-items: stretch;
    gap: 0;
    padding: 0;
    border-radius: 22px;
    background: var(--paper-2);
    overflow: hidden;
  }
  .menu .emojis {
    justify-content: space-around;
    padding: 6px;
    border-bottom: 1px solid var(--line-soft);
  }
  .item {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 50px;
    padding: 0 18px;
    border: 0;
    background: none;
    text-align: left;
    font: 650 1rem/1.2 var(--font-ui);
    color: var(--ink);
  }
  .item + .item {
    border-top: 1px solid var(--line-soft);
  }
  .item :global(svg) {
    color: var(--ink-soft);
  }
  .emoji,
  .more,
  .iconbtn {
    width: 46px;
    height: 46px;
    border-radius: 50%;
    border: 0;
    background: none;
    font-size: 1.6rem;
    line-height: 1;
    display: grid;
    place-items: center;
    color: var(--ink-soft);
  }
  .emoji.mine {
    background: var(--teal-soft);
  }
  .more {
    background: var(--line-soft);
  }
  .any {
    width: 220px;
    height: 46px;
    border: 0;
    outline: 0;
    background: none;
    padding: 0 14px;
    font: 600 1.1rem/1 var(--font-ui);
    color: var(--ink);
  }
</style>
