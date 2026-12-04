<script lang="ts">
  // A photo in a message: the tiny blurred preview at once, then the real
  // picture (downloaded and decrypted by Rust) when it's ready.
  import { call, type Message } from './backend.ts';

  let { message }: { message: Message } = $props();
  let src = $state('');
  let failed = $state(false);
  const photo = $derived(message.photo!);
  const ratio = $derived(photo.width && photo.height ? `${photo.width} / ${photo.height}` : '4 / 3');

  $effect(() => {
    const id = message.id;
    let cancelled = false;
    src = '';
    failed = false;
    call('photo', { message: id })
      .then((url) => !cancelled && (src = url))
      .catch(() => !cancelled && (failed = true));
    return () => (cancelled = true);
  });
</script>

<span class="photo" style:aspect-ratio={ratio}>
  {#if photo.preview}
    <img class="preview" src="data:image/jpeg;base64,{photo.preview}" alt="" aria-hidden="true" />
  {/if}
  {#if src}
    <img class="full" {src} alt={message.body || 'Photo'} />
  {:else if failed}
    <span class="gone">Photo unavailable</span>
  {/if}
</span>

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
  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .preview {
    filter: blur(12px);
    transform: scale(1.15);
  }
  .gone {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-size: 0.8rem;
    color: var(--ink-subtle);
  }
</style>
