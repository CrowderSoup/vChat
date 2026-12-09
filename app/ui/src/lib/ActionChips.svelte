<script lang="ts">
  // Design screen 13 (Option A): at most two chips under a received message,
  // from what the phone found in it. Tap to act; long-press a chip for an ✕
  // that dismisses it for good (remembered per message).
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { type Message } from './backend.ts';
  import { suggestions, type Entity, type Suggestion } from './suggest.ts';
  import {
    addToCalendar,
    dismiss,
    dismissed,
    entitiesFor,
    learnPlatform,
    openMap,
    prefs,
    startTask,
  } from './actions.svelte.ts';

  let { message, from }: { message: Message; from: string } = $props();

  let found = $state<Entity[]>([]);
  let gone = $state<string[]>([]);
  let armed = $state<string | null>(null);
  let anchor: HTMLElement | undefined = $state();

  $effect(() => {
    if (!prefs.suggest || message.outgoing || !message.body) return;
    learnPlatform();
    const id = message.id;
    gone = dismissed(id);
    entitiesFor(message).then((entities) => {
      if (message.id !== id || !entities.length) return;
      // Found after the chat scrolled to the newest message: stay there.
      const list = anchor?.closest('.convo');
      const stick = list && list.scrollHeight - list.scrollTop - list.clientHeight < 80;
      found = entities;
      if (stick) tick().then(() => (list.scrollTop = list.scrollHeight));
    });
  });

  const chips = $derived(
    prefs.suggest && !message.outgoing && message.body
      ? suggestions(message.body, found, { calendar: prefs.android }).filter((s) => !gone.includes(s.kind))
      : [],
  );

  const icons = { calendar: 'calendar', task: 'checkbox', map: 'map' } as const;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  function pressStart(kind: string) {
    held = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      held = true;
      armed = kind;
      navigator.vibrate?.(15);
    }, 450);
  }
  function pressEnd() {
    clearTimeout(timer);
  }

  function run(chip: Suggestion) {
    if (held) return;
    armed = null;
    if (chip.kind === 'calendar') addToCalendar(chip, from);
    else if (chip.kind === 'task') startTask({ title: chip.title, due: chip.due, from });
    else openMap(chip.address);
  }

  function drop(kind: string) {
    dismiss(message.id, kind);
    gone = [...gone, kind];
    armed = null;
  }
</script>

<div class="anchor" bind:this={anchor}>
{#if chips.length}
  <div class="acts-row">
    {#each chips as chip (chip.kind)}
      <span class="act" class:armed={armed === chip.kind}>
        <button
          class="go"
          onpointerdown={() => pressStart(chip.kind)}
          onpointerup={pressEnd}
          onpointerleave={pressEnd}
          onpointercancel={pressEnd}
          oncontextmenu={(e) => {
            e.preventDefault();
            armed = chip.kind;
          }}
          onclick={() => run(chip)}
        >
          <Icon name={icons[chip.kind]} size={17} />{chip.label}
        </button>
        {#if armed === chip.kind}
          <button class="x" onclick={() => drop(chip.kind)} aria-label="Don't suggest this">
            <Icon name="close" size={16} />
          </button>
        {/if}
      </span>
    {/each}
  </div>
{/if}
</div>

<style>
  /* Not a box of its own: no extra gap in the chat for messages without chips. */
  .anchor {
    display: contents;
  }
  .acts-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: -1px 0 4px 2px;
  }
  .act {
    display: inline-flex;
    align-items: stretch;
    min-height: 34px;
    border-radius: 999px;
    border: 1px solid var(--edge);
    background: var(--card);
    color: var(--teal-strong);
    overflow: hidden;
  }
  .act.armed {
    border-color: var(--teal);
  }
  .go,
  .x {
    border: 0;
    background: none;
    color: inherit;
    display: inline-flex;
    align-items: center;
  }
  .go {
    gap: 6px;
    padding: 4px 12px;
    font: 700 0.875rem/1.2 var(--font-ui);
    text-align: left;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  /* app.css draws every icon at 22px; chips want them smaller (mockup 13). */
  .go :global(svg.i) {
    width: 17px;
    height: 17px;
    stroke-width: 2.1;
  }
  .x :global(svg.i) {
    width: 16px;
    height: 16px;
  }
  .x {
    padding: 0 10px 0 4px;
    color: var(--ink-subtle);
  }
</style>
