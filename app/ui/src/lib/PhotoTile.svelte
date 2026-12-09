<script lang="ts">
  // One of a message's photos: the tiny blurred preview at once, then the
  // real picture (downloaded and decrypted by Rust) when it's ready.
  import { call, type PhotoRef } from './backend.ts';

  let { message, index, photo, alt }: { message: string; index: number; photo: PhotoRef; alt: string } = $props();
  let src = $state('');
  let failed = $state(false);

  $effect(() => {
    const id = message;
    const at = index;
    let cancelled = false;
    src = '';
    failed = false;
    call('photo', { message: id, index: at })
      .then((url) => !cancelled && (src = url))
      .catch(() => !cancelled && (failed = true));
    return () => (cancelled = true);
  });
</script>

{#if photo.preview}
  <img class="preview" src="data:image/jpeg;base64,{photo.preview}" alt="" aria-hidden="true" />
{/if}
{#if src}
  <img class="full" {src} {alt} />
{:else if failed}
  <span class="gone">Photo unavailable</span>
{/if}

<style>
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
