<script lang="ts">
  // A message's photos (design screen 9): one at its own shape, or a 2-column
  // grid of up to four, the fourth saying "+N" when there are more. Each tile
  // carries data-index, so the bubble's tap knows which one to open.
  import PhotoTile from './PhotoTile.svelte';
  import { photoLabel, photosOf, type Message } from './backend.ts';

  let { message }: { message: Message } = $props();
  const photos = $derived(photosOf(message));
  const shown = $derived(photos.slice(0, 4));
  const more = $derived(photos.length - shown.length);
  const first = $derived(photos[0]);
  const ratio = $derived(first?.width && first?.height ? `${first.width} / ${first.height}` : '4 / 3');
  const alt = $derived(message.body || photoLabel(message));
</script>

{#if photos.length === 1}
  <span class="photo" style:aspect-ratio={ratio} data-index="0">
    <PhotoTile message={message.id} index={0} photo={first} {alt} />
  </span>
{:else}
  <span class="grid" class:odd={shown.length === 3}>
    {#each shown as photo, i (i)}
      <span class="tile" data-index={i}>
        <PhotoTile message={message.id} index={i} {photo} alt="{alt} ({i + 1} of {photos.length})" />
        {#if i === 3 && more > 0}<span class="more">+{more}</span>{/if}
      </span>
    {/each}
  </span>
{/if}

<style>
  .photo {
    position: relative;
    display: block;
    width: min(240px, 62vw);
    max-height: 320px;
    border-radius: 14px;
    overflow: hidden;
    background: var(--line-soft);
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 3px;
    width: min(240px, 62vw);
    border-radius: 14px;
    overflow: hidden;
  }
  .tile {
    position: relative;
    display: block;
    height: 7rem;
    overflow: hidden;
    background: var(--line-soft);
  }
  /* Three: the last one goes full width. */
  .odd .tile:last-child {
    grid-column: span 2;
  }
  .more {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: rgb(17 22 29 / 0.5);
    color: #fff;
    font: 800 1.375rem/1 var(--font-ui);
  }
</style>
