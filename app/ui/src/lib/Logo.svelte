<script lang="ts">
  // vChat's mark: a chat bubble that is also a padlock, family chat only
  // family can read. Coral is vChat's own note, as copper is vJournal's and
  // marigold vTodo's. Same drawing as server/static/vchat/logo.svg.
  let { size = 44 }: { size?: number } = $props();
</script>

<svg viewBox="0 0 40 44" width={size} height={size * 1.1} aria-hidden="true">
  <path d="M13 20v-6a7 7 0 0 1 14 0v6" fill="none" stroke="#E8735A" stroke-width="3.8" stroke-linecap="round" />
  <path
    d="M10 16h20a7 7 0 0 1 7 7v6a7 7 0 0 1-7 7H18l-8 6v-6a7 7 0 0 1-7-7v-6a7 7 0 0 1 7-7z"
    fill="#0F766E"
  />
  <g fill="#FFFFFF">
    <circle cx="13" cy="26" r="2.4" /><circle cx="20" cy="26" r="2.4" /><circle cx="27" cy="26" r="2.4" />
  </g>
</svg>
