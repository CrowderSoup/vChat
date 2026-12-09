<script lang="ts">
  // The Add task flow (design screens 15 and 17) and the little toast that
  // says how it went. Opened from a chip or the long-press menu.
  import ConnectVtodo from './ConnectVtodo.svelte';
  import TaskSheet from './TaskSheet.svelte';
  import { flow, toast } from './actions.svelte.ts';

  function close() {
    flow.task = null;
    flow.connecting = false;
  }
</script>

{#if flow.task && flow.connecting}
  <ConnectVtodo onclose={close} ondone={() => (flow.connecting = false)} />
{:else if flow.task}
  <TaskSheet
    draft={flow.task}
    onclose={close}
    onadded={() => {
      close();
      toast('Added to vTodo');
    }}
    onsignedout={() => (flow.connecting = true)}
  />
{/if}
{#if flow.toast}
  <div class="toast" role="status">{flow.toast}</div>
{/if}

<style>
  .toast {
    position: fixed;
    left: 50%;
    bottom: calc(max(calc(96px + env(safe-area-inset-bottom, 0px)), 108px) + var(--kb, 0px));
    transform: translateX(-50%);
    z-index: 60;
    padding: 10px 16px;
    border-radius: 999px;
    background: var(--ink);
    color: var(--paper);
    font: 700 0.9rem/1.2 var(--font-ui);
    box-shadow: var(--shadow-md);
    max-width: calc(100vw - 32px);
    text-align: center;
  }
</style>
