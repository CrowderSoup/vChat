<script lang="ts">
  // You → Your other devices: what else is signed in as you, and Remove
  // (signs it out and takes it out of your chats).
  import { onMount } from 'svelte';
  import { call, when, type OwnDevice } from './backend.ts';

  let devices = $state<OwnDevice[]>([]);
  let confirming = $state('');
  let busy = $state(false);
  let error = $state('');

  async function load() {
    devices = await call('own_devices').catch(() => devices);
  }
  onMount(load);

  function seen(device: OwnDevice): string {
    if (!device.last_seen) return '';
    const ms = Date.parse(device.last_seen);
    // The server only keeps it to within five minutes.
    return Date.now() - ms < 10 * 60_000 ? 'Active now' : `Last active ${when(ms)}`;
  }

  async function remove(id: string) {
    busy = true;
    error = '';
    try {
      await call('reject_device', { device: id });
      confirming = '';
      devices = devices.filter((d) => d.id !== id);
      // Also takes it out of every chat (now rather than at the next sync).
      call('link_status').catch(() => {});
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't remove it.";
    } finally {
      busy = false;
    }
  }
</script>

{#if devices.length}
  <div class="section">Your other devices</div>
  <div class="card">
    {#each devices as device (device.id)}
      <div class="row">
        <div class="text">
          <span class="title">{device.name}{device.platform === 'web' ? ' (browser)' : ''}</span>
          <span class="meta wrap">
            {confirming === device.id ? "Remove it? It's signed out, and gets no more of your messages." : seen(device)}
          </span>
        </div>
        {#if confirming === device.id}
          <button class="btn ghost sm" onclick={() => (confirming = '')} disabled={busy}>Keep</button>
          <button class="btn danger sm" onclick={() => remove(device.id)} disabled={busy}>Remove</button>
        {:else}
          <button class="btn ghost sm" onclick={() => (confirming = device.id)}>Remove</button>
        {/if}
      </div>
    {/each}
  </div>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
{/if}

<style>
  .wrap {
    white-space: normal;
  }
  .sm {
    width: auto;
    min-height: 38px;
    padding: 0 14px;
    border-radius: 12px;
    font-size: 0.88rem;
    flex: none;
  }
</style>
