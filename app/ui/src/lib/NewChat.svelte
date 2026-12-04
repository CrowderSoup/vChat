<script lang="ts">
  // Design screen 4: message someone by their exact handle (no directory).
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { call, type Chat } from './backend.ts';

  let { onclose, onstarted }: { onclose: () => void; onstarted: (chat: Chat) => void } = $props();
  let handle = $state('');
  let busy = $state(false);
  let error = $state('');
  let field: HTMLInputElement | undefined = $state();

  // autofocus alone doesn't bring up the keyboard in Android's WebView.
  onMount(() => {
    setTimeout(() => field?.focus(), 50);
  });

  async function start(event: SubmitEvent) {
    event.preventDefault();
    error = '';
    busy = true;
    try {
      onstarted(await call('start_dm', { handle }));
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't start the chat.";
    } finally {
      busy = false;
    }
  }
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<form class="sheet" onsubmit={start} aria-label="New chat">
  <div class="grab"></div>
  <div class="head">
    <h2>Message someone</h2>
    <button type="button" class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="close" /></button>
  </div>
  <label class="input">
    <span aria-hidden="true">@</span>
    <input
      bind:this={field}
      bind:value={handle}
      placeholder="handle"
      autocapitalize="off"
      autocomplete="off"
      spellcheck="false"
      aria-label="Their handle"
    />
  </label>
  <p class="fine">Handles have to match exactly. There's no directory to browse.</p>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  <button class="btn" type="submit" disabled={busy || !handle.trim()}>{busy ? 'Starting…' : 'Message'}</button>
</form>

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
    background: var(--paper);
    border-radius: 26px 26px 0 0;
    padding: 10px 16px calc(24px + env(safe-area-inset-bottom, 0px));
    display: grid;
    gap: 12px;
    box-shadow: var(--shadow-lg);
  }
  .grab {
    width: 40px;
    height: 4px;
    border-radius: 4px;
    background: var(--box-line);
    margin: 0 auto;
  }
  .head {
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
  .input {
    height: 52px;
    border-radius: 14px;
    border: 1.5px solid var(--teal);
    background: var(--card);
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 14px;
    box-shadow: 0 0 0 4px var(--focus);
    color: var(--ink-subtle);
    font-weight: 700;
  }
  .input input {
    flex: 1;
    border: 0;
    outline: 0;
    background: none;
    font: 600 1.05rem/1 var(--font-ui);
    color: var(--ink);
    min-width: 0;
  }
  .fine {
    text-align: left;
    margin: 0;
  }
</style>
