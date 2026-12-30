<script lang="ts">
  // vChat's mark: overlapping conversation bubbles with a keyhole inside,
  // family chat only family can read. Warm terracotta is vChat's own note,
  // as copper is vJournal's and marigold vTodo's. Same drawing as
  // server/static/vchat/logo.svg.
  let { size = 44 }: { size?: number } = $props();
</script>

<svg viewBox="0 0 40 44" width={size} height={size * 1.1} aria-hidden="true">
  <path
    d="M12 10.8V9a6 6 0 0 1 6-6h13a6 6 0 0 1 6 6v8.5a6 6 0 0 1-2.5 4.88V26a1 1 0 0 1-1.64.77l-1.16-.9V19.5a8.7 8.7 0 0 0-8.7-8.7z"
    fill="#D95D48"
  />
  <path
    d="M9 13h14a6.5 6.5 0 0 1 6.5 6.5v8A6.5 6.5 0 0 1 23 34H13l-5.8 4.8A1.2 1.2 0 0 1 5.2 37.9V33.6A6.5 6.5 0 0 1 2.5 27.5v-8A6.5 6.5 0 0 1 9 13z"
    fill="#0F766E"
  />
  <circle cx="16" cy="21.2" r="3.2" fill="#FFFFFF" />
  <path d="M14.3 22.8h3.4l.85 5.4a1 1 0 0 1-1 1.15h-3.1a1 1 0 0 1-1-1.15z" fill="#FFFFFF" />
</svg>
