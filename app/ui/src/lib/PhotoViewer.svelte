<script lang="ts">
  // Design screen 8: full screen. "Save to phone" copies it into the
  // gallery; until then it lives only inside vChat. A message with several
  // photos: swipe left and right (or the arrow keys) through them.
  import Icon from './Icon.svelte';
  import { call, inBrowser, photosOf, type Message } from './backend.ts';

  let { message, start = 0, onclose }: { message: Message; start?: number; onclose: () => void } = $props();
  const count = $derived(Math.max(1, photosOf(message).length));
  // svelte-ignore state_referenced_locally
  let index = $state(start);
  let srcs = $state<Record<number, string>>({});
  let failed = $state<Record<number, boolean>>({});
  let note = $state('');
  const src = $derived(srcs[index] ?? '');

  // Decrypted when shown; kept, so swiping back is instant.
  $effect(() => {
    const at = index;
    if (srcs[at] || failed[at]) return;
    let cancelled = false;
    call('photo', { message: message.id, index: at })
      .then((url) => !cancelled && (srcs[at] = url))
      .catch(() => !cancelled && (failed[at] = true));
    return () => (cancelled = true);
  });

  function go(step: number) {
    const next = index + step;
    if (next < 0 || next >= count) return;
    index = next;
    note = '';
  }

  // Swipe: the picture follows the finger; far enough → the next one.
  let startX = 0;
  let startY = 0;
  let pointer: number | null = null;
  let dx = $state(0);
  function down(e: PointerEvent) {
    if (count < 2 || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if ((e.target as Element).closest('button')) return;
    try {
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // Gone already: no swipe.
    }
    startX = e.clientX;
    startY = e.clientY;
    pointer = e.pointerId;
    dx = 0;
  }
  function move(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    const x = e.clientX - startX;
    if (Math.abs(e.clientY - startY) > Math.abs(x) && Math.abs(x) < 10) return;
    // Resist past the ends.
    const edge = (x > 0 && index === 0) || (x < 0 && index === count - 1);
    dx = edge ? x / 3 : x;
  }
  // Only a finger lifted turns the page; a cancelled pointer (the system
  // took the gesture) just springs back.
  function up(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    pointer = null;
    if (e.type === 'pointerup') {
      if (dx < -60) go(1);
      else if (dx > 60) go(-1);
    }
    dx = 0;
  }

  function key(e: KeyboardEvent) {
    if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'Escape') onclose();
  }

  async function save() {
    note = '';
    try {
      await call('save_photo', { message: message.id, index });
      note = inBrowser ? 'Saved to your downloads, unencrypted.' : 'Saved to Pictures/vChat. Your gallery may back it up unencrypted.';
    } catch (e) {
      note = (e as { message?: string })?.message ?? "Couldn't save it.";
    }
  }
</script>

<svelte:window onkeydown={key} />

<div class="viewer" role="dialog" aria-modal="true" aria-label="Photo">
  <div class="top">
    <button class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="back" /></button>
    <div class="who">
      <b>{message.outgoing ? 'You' : message.sender_handle}</b>
      <span>{new Date(message.sent_at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
    </div>
    {#if count > 1}<span class="count" aria-live="polite">{index + 1} / {count}</span>{/if}
  </div>
  <div
    class="pic"
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={up}
    role="presentation"
  >
    <div class="slide" class:moving={dx !== 0} style:transform="translateX({dx}px)">
      {#if src}
        <img {src} alt={message.body || 'Photo'} draggable="false" />
      {:else if failed[index]}
        <p>Couldn't load this photo.</p>
      {:else}
        <p>Decrypting…</p>
      {/if}
    </div>
    {#if count > 1}
      <button class="nav prev" onclick={() => go(-1)} disabled={index === 0} aria-label="Previous photo"><Icon name="back" /></button>
      <button class="nav next" onclick={() => go(1)} disabled={index === count - 1} aria-label="Next photo"><Icon name="chevron" /></button>
    {/if}
  </div>
  {#if message.body}<p class="caption">{message.body}</p>{/if}
  {#if note}<p class="caption small">{note}</p>{/if}
  <div class="acts">
    <button onclick={save} disabled={!src}><Icon name="download" /><span>{inBrowser ? 'Download' : 'Save to phone'}</span></button>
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
  .who {
    flex: 1;
    display: flex;
    flex-direction: column;
  }
  .top span {
    font-size: 0.76rem;
    opacity: 0.7;
  }
  .top .count {
    font: 700 0.875rem/1 var(--font-ui);
    opacity: 0.85;
    padding-right: 6px;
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
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    /* Horizontal drags are ours (swiping between photos); pinch still zooms. */
    touch-action: pinch-zoom;
  }
  .slide {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    transition: transform 0.18s ease-out;
  }
  .slide.moving {
    transition: none;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    touch-action: pinch-zoom;
    -webkit-user-drag: none;
  }
  .nav {
    position: absolute;
    top: 50%;
    margin-top: -22px;
    width: 44px;
    height: 44px;
    border-radius: 50%;
    border: 0;
    background: rgb(0 0 0 / 0.35);
    color: #fff;
    display: none;
    place-items: center;
  }
  .nav:disabled {
    visibility: hidden;
  }
  .prev {
    left: 10px;
  }
  .next {
    right: 10px;
  }
  /* Arrows for a mouse; fingers swipe. Without a mouse they're still
     there for screen readers, just not drawn. */
  @media (pointer: fine) {
    .nav {
      display: grid;
    }
  }
  @media not all and (pointer: fine) {
    .nav {
      display: block;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      clip-path: inset(50%);
      white-space: nowrap;
    }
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
