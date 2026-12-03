<script lang="ts">
  import '#lib/theme/fonts.css';
  import '#lib/theme/tokens.css';
  import '../app.css';
  let { children } = $props();
</script>

{@render children()}
