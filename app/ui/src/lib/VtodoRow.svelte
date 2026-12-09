<script lang="ts">
  // You → Connected: vTodo (design screens 4 and 17). Connect, or who it's
  // connected as and Disconnect.
  import { onMount } from 'svelte';
  import ConnectVtodo from './ConnectVtodo.svelte';
  import Icon from './Icon.svelte';
  import { call, type VtodoStatus } from './backend.ts';

  let status = $state<VtodoStatus | null>(null);
  let connecting = $state(false);
  let busy = $state(false);

  onMount(async () => {
    status = await call('vtodo_status').catch(() => null);
  });

  async function disconnect() {
    busy = true;
    await call('vtodo_disconnect').catch(() => {});
    status = await call('vtodo_status').catch(() => null);
    busy = false;
  }
</script>

<div class="row">
  <span class="vtodo-dot"><Icon name="checkbox" /></span>
  <div class="text">
    <span class="title">vTodo</span>
    <span class="meta">{status?.connected ? `Connected as @${status.username}` : 'Not connected'}</span>
  </div>
  {#if status?.connected}
    <button class="btn ghost sm" onclick={disconnect} disabled={busy}>Disconnect</button>
  {:else if status}
    <button class="btn sm" onclick={() => (connecting = true)}>Connect</button>
  {/if}
</div>
{#if connecting}
  <ConnectVtodo
    onclose={() => (connecting = false)}
    ondone={(username) => {
      connecting = false;
      status = { connected: true, username };
    }}
  />
{/if}

<style>
  .vtodo-dot {
    width: 38px;
    height: 38px;
    border-radius: 11px;
    display: grid;
    place-items: center;
    background: var(--marigold-soft);
    color: var(--marigold-ink);
    flex: none;
  }
  .btn.sm {
    width: auto;
    min-height: 34px;
    padding: 0 14px;
    border-radius: 12px;
    font-size: 0.82rem;
    flex: none;
  }
</style>
