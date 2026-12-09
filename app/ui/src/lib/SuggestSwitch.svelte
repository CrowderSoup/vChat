<script lang="ts">
  // You → Chats: the "Suggest actions" switch (design screen 4). On this
  // device only; on by default. Same markup and look as the typing switch
  // above it.
  import { prefs, setSuggest } from './actions.svelte.ts';
</script>

<label class="row">
  <span class="text">
    <span class="title">Suggest actions</span>
    <span class="meta">Calendar, tasks and maps from messages. On this phone only.</span>
  </span>
  <input
    type="checkbox"
    class="toggle"
    checked={prefs.suggest}
    onchange={(e) => setSuggest(e.currentTarget.checked)}
  />
</label>

<style>
  .toggle {
    appearance: none;
    -webkit-appearance: none;
    width: 44px;
    height: 26px;
    margin: 0;
    border-radius: 999px;
    background: var(--box-line);
    position: relative;
    flex: none;
    cursor: pointer;
  }
  .toggle::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    transition: left 0.15s;
  }
  .toggle:checked {
    background: var(--teal);
  }
  .toggle:checked::after {
    left: 21px;
  }
</style>
