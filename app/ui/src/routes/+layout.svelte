<script lang="ts">
  import '#lib/theme/fonts.css';
  import '#lib/theme/tokens.css';
  import '../app.css';
  import { onMount } from 'svelte';
  let { children } = $props();

  // --kb: how much of the page the keyboard covers. Android reports the
  // keyboard's height (--kb-native, from the push plugin); where the WebView
  // already shrank for it (older, non-edge-to-edge phones), subtract that.
  onMount(() => {
    let full = window.innerHeight;
    const update = () => {
      const root = document.documentElement;
      const native = parseFloat(getComputedStyle(root).getPropertyValue('--kb-native')) || 0;
      if (native === 0) full = Math.max(full, window.innerHeight);
      const shrunk = Math.max(0, full - window.innerHeight);
      root.style.setProperty('--kb', `${Math.max(0, native - shrunk)}px`);
    };
    window.addEventListener('vchat-keyboard', update);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('vchat-keyboard', update);
      window.removeEventListener('resize', update);
    };
  });
</script>

{@render children()}
