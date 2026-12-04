<script lang="ts">
  // Design screen 8: full screen. "Save to phone" copies it into the
  // gallery; until then it lives only inside vChat.
  import Icon from './Icon.svelte';
  import { call, type Message } from './backend.ts';

  let { message, onclose }: { message: Message; onclose: () => void } = $props();
  let src = $state('');
  let note = $state('');

  $effect(() => {
    call('photo', { message: message.id }).then((url) => (src = url));
  });

  async function save() {
    note = '';
    try {
      await call('save_photo', { message: message.id });
      note = 'Saved to Pictures/vChat. Your gallery may back it up unencrypted.';
    } catch (e) {
      note = (e as { message?: string })?.message ?? "Couldn't save it.";
    }
  }
</script>

<div class="viewer" role="dialog" aria-label="Photo">
  <div class="top">
    <button class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="back" /></button>
    <div>
      <b>{message.outgoing ? 'You' : message.sender_handle}</b>
      <span>{new Date(message.sent_at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
    </div>
  </div>
  <div class="pic">
    {#if src}<img {src} alt={message.body || 'Photo'} />{:else}<p>Decrypting…</p>{/if}
  </div>
  {#if message.body}<p class="caption">{message.body}</p>{/if}
  {#if note}<p class="caption small">{note}</p>{/if}
  <div class="acts">
    <button onclick={save} disabled={!src}><Icon name="download" /><span>Save to phone</span></button>
  </div>
</div>

<style>
  .viewer {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: #0b0f14;
    color: #f2f5f8;
    display: flex;
    flex-direction: column;
    padding: max(env(safe-area-inset-top, 0px), 28px) 0 max(env(safe-area-inset-bottom, 0px), 20px);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
  }
  .top div {
    display: flex;
    flex-direction: column;
  }
  .top span {
    font-size: 0.76rem;
    opacity: 0.7;
  }
  .iconbtn {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 0;
    background: none;
    color: #fff;
    display: grid;
    place-items: center;
  }
  .pic {
    flex: 1;
    min-height: 0;
    display: grid;
    place-items: center;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    touch-action: pinch-zoom;
  }
  .caption {
    margin: 8px 16px 0;
    font-size: 0.92rem;
  }
  .small {
    font-size: 0.8rem;
    opacity: 0.8;
  }
  .acts {
    display: flex;
    justify-content: space-around;
    padding: 14px 0 6px;
  }
  .acts button {
    display: grid;
    justify-items: center;
    gap: 4px;
    border: 0;
    background: none;
    color: #dfe5ea;
    font: 600 0.78rem/1 var(--font-ui);
  }
</style>
