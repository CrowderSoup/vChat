<script lang="ts">
  // The few icons the app draws, from the vSuite set (packages/theme/icons.svg)
  // plus the chat ones from the first-pass designs. 22px (app.css) unless
  // `size` says otherwise: inline, since the stylesheet's size beats the
  // width/height attributes.
  let { name, size }: { name: string; size?: number } = $props();
</script>

<svg
  class="i"
  viewBox="0 0 24 24"
  width={size ?? 22}
  height={size ?? 22}
  style:width={size ? `${size}px` : undefined}
  style:height={size ? `${size}px` : undefined}
  aria-hidden="true"
>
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
  {:else if name === 'check2'}
    <path d="M2.5 12.5l4.5 4.5L16.5 7.5" /><path d="M11.5 16.5l.5.5L21.5 7.5" />
  {:else if name === 'clock'}
    <circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />
  {:else if name === 'refresh'}
    <path d="M20 12a8 8 0 1 1-2.5-5.8" /><path d="M20 4v4h-4" />
  {:else if name === 'close'}
    <path d="M6 6l12 12M18 6L6 18" />
  {:else if name === 'hash'}
    <path d="M5 9h14M4 15h14M10 4L8 20M16 4l-2 16" />
  {:else if name === 'people'}
    <circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.8c1.6.9 2.6 2.6 3 5.2" />
  {:else if name === 'bell'}
    <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" />
  {:else if name === 'bell-off'}
    <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0M3 3l18 18" />
  {:else if name === 'image'}
    <rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="M4 18l5-5 4 4 3-3 4 4" />
  {:else if name === 'download'}
    <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />
  {:else if name === 'edit'}
    <path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" />
  {:else if name === 'chevron'}
    <path d="M9 6l6 6-6 6" />
  {:else if name === 'reply'}
    <path d="M10 7L4 12l6 5" /><path d="M4 12h10a6 6 0 0 1 6 6v1" />
  {:else if name === 'alert'}
    <path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17v.01" />
  {/if}
</svg>
