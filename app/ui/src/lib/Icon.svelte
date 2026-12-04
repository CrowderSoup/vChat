<script lang="ts">
  // The few icons the app draws, from the vSuite set (packages/theme/icons.svg)
  // plus the chat ones from the first-pass designs.
  let { name, size = 22 }: { name: string; size?: number } = $props();
</script>

<svg class="i" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
  {#if name === 'chat'}
    <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" /><path d="M8 10h8M8 13h5" />
  {:else if name === 'user'}
    <circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" />
  {:else if name === 'key'}
    <circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M16 7l3 3M19 4l2 2" />
  {:else if name === 'lock'}
    <rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" />
  {:else if name === 'plus'}
    <path d="M12 5v14M5 12h14" />
  {:else if name === 'back'}
    <path d="M15 5l-7 7 7 7" />
  {:else if name === 'send'}
    <path d="M4 12l16-8-6 16-2.5-6.5z" /><path d="M11.5 13.5L20 4" />
  {:else if name === 'check'}
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  {:else if name === 'clock'}
    <circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />
  {:else if name === 'refresh'}
    <path d="M20 12a8 8 0 1 1-2.5-5.8" /><path d="M20 4v4h-4" />
  {:else if name === 'close'}
    <path d="M6 6l12 12M18 6L6 18" />
  {:else if name === 'alert'}
    <path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17v.01" />
  {/if}
</svg>
