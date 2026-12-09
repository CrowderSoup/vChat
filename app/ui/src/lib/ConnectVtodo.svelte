<script lang="ts">
  // Design screen 17: connect vTodo once, the way vChat itself signs in: a
  // code, approved in the browser. The tokens stay in Rust.
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { call } from './backend.ts';

  let { onclose, ondone }: { onclose: () => void; ondone: (username: string) => void } = $props();

  let code = $state('');
  let error = $state('');
  let waiting = $state(false);

  async function start() {
    error = '';
    code = '';
    try {
      code = (await call('vtodo_connect_start')).user_code;
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't reach vTodo.";
      return;
    }
    waiting = true;
    try {
      const result = await call('vtodo_connect_wait');
      if (result.result === 'connected') ondone(result.username);
      else if (result.result === 'denied') error = "It wasn't approved.";
      else if (result.result === 'expired') error = 'The code expired.';
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't finish connecting.";
    } finally {
      waiting = false;
    }
  }

  onMount(() => {
    start();
    // Closed while waiting: stop asking vTodo.
    return () => {
      call('vtodo_connect_cancel').catch(() => {});
    };
  });
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<div class="sheet" role="dialog" aria-label="Connect vTodo">
  <div class="grab"></div>
  <div class="head">
    <h2>Connect vTodo</h2>
    <button type="button" class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="close" /></button>
  </div>
  <p class="lead">So “Add task” can put tasks in your vTodo. Approve it in the browser; check it shows this code:</p>
  <div class="codebig" aria-live="polite">{code || '···'}</div>
  {#if error}
    <p class="note error" role="alert">{error}</p>
    <button class="btn" onclick={start}>Try again</button>
  {:else}
    <button class="btn" onclick={() => call('vtodo_connect_open').catch(() => {})} disabled={!code}>
      <Icon name="external" size={18} />Open vTodo to approve
    </button>
    {#if waiting}<p class="fine">Waiting for approval…</p>{/if}
  {/if}
  <p class="fine">vChat only gets to add and read your tasks. Disconnect any time.</p>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 50;
  }
  .sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: var(--kb, 0px);
    z-index: 55;
    background: var(--paper);
    border-radius: 26px 26px 0 0;
    padding: 10px 16px max(calc(24px + env(safe-area-inset-bottom, 0px)), 30px);
    display: grid;
    gap: 12px;
    box-shadow: var(--shadow-lg);
    max-width: 640px;
    margin: 0 auto;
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
  .lead {
    margin: 0;
    color: var(--ink-soft);
    font-size: 0.95rem;
  }
  .codebig {
    font: 700 2rem/1 var(--font-mono);
    letter-spacing: 0.12em;
    text-align: center;
    padding: 16px;
    border-radius: 16px;
    background: var(--card);
    border: 1px solid var(--line);
    color: var(--teal-strong);
  }
  .fine {
    margin: 0;
  }
  .btn :global(svg.i) {
    width: 18px;
    height: 18px;
  }
</style>
