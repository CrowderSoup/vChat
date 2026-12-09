<script lang="ts">
  // Design screen 4: message someone by their exact handle (no directory),
  // a new channel in a space, or a new space.
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { call, type Chat } from './backend.ts';

  let {
    spaces,
    onclose,
    onstarted,
  }: { spaces: Chat[]; onclose: () => void; onstarted: (chat: Chat) => void } = $props();

  let mode = $state<'person' | 'channel' | 'space'>('person');
  let value = $state('');
  let invite = $state('');
  let space = $state('');
  let busy = $state(false);
  let made = $state<Chat | null>(null);
  let error = $state('');
  let field: HTMLInputElement | undefined = $state();

  $effect(() => {
    if (!space && spaces.length) space = spaces[0].id;
  });

  // autofocus alone doesn't bring up the keyboard in Android's WebView.
  function focus() {
    setTimeout(() => field?.focus(), 50);
  }
  onMount(focus);

  function switchTo(next: typeof mode) {
    mode = next;
    value = '';
    error = '';
    focus();
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    error = '';
    busy = true;
    try {
      if (mode === 'person') {
        onstarted(await call('start_dm', { handle: value }));
      } else if (mode === 'channel') {
        onstarted(await call('create_channel', { space, name: value }));
      } else {
        // Made already (a failed invite before): don't make a second one.
        const created = made ?? (await call('create_space', { name: value }));
        made = created;
        if (invite.trim()) {
          try {
            await call('invite', { space: created.id, handle: invite });
          } catch (e) {
            invite = '';
            throw new Error(
              `${created.title} is made, but ${(e as { message?: string })?.message ?? "that invite didn't work"}. Fix the name and try again, or leave it empty to open the space.`,
            );
          }
        }
        const [general] = (await call('chats')).filter((s) => s.chat.space === created.id).map((s) => s.chat);
        onstarted(general ?? created);
      }
    } catch (e) {
      error = (e as { message?: string })?.message ?? "That didn't work.";
    } finally {
      busy = false;
    }
  }

  const labels = {
    person: { title: 'Message someone', placeholder: 'handle', prefix: '@', button: 'Message' },
    channel: { title: 'New channel', placeholder: 'groceries', prefix: '#', button: 'Make channel' },
    space: { title: 'New space', placeholder: 'Household', prefix: '', button: 'Make space' },
  };
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<form class="sheet" onsubmit={submit} aria-label={labels[mode].title}>
  <div class="grab"></div>
  <div class="head">
    <h2>{labels[mode].title}</h2>
    <button type="button" class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="close" /></button>
  </div>
  {#if mode === 'channel' && spaces.length > 1}
    <select bind:value={space} aria-label="Space">
      {#each spaces as s (s.id)}<option value={s.id}>{s.title}</option>{/each}
    </select>
  {/if}
  <label class="input">
    {#if labels[mode].prefix}<span aria-hidden="true">{labels[mode].prefix}</span>{/if}
    <input
      bind:this={field}
      bind:value
      placeholder={labels[mode].placeholder}
      autocapitalize={mode === 'space' ? 'words' : 'off'}
      autocomplete="off"
      spellcheck="false"
      aria-label={mode === 'person' ? 'Their handle' : 'Name'}
    />
  </label>
  {#if mode === 'space'}
    <label class="input soft">
      <span aria-hidden="true">@</span>
      <input bind:value={invite} placeholder="who else? (optional)" autocapitalize="off" autocomplete="off" spellcheck="false" aria-label="Invite (handle)" />
    </label>
    <p class="fine">A space starts with #general. Everyone in it is in every channel.</p>
  {:else if mode === 'person'}
    <p class="fine">Handles have to match exactly. There's no directory to browse.</p>
  {:else}
    <p class="fine">Everyone in {spaces.find((s) => s.id === space)?.title ?? 'the space'} will be in it.</p>
  {/if}
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  <button class="btn" type="submit" disabled={busy || !value.trim() || (mode === 'channel' && !space)}>
    {busy ? 'Working…' : labels[mode].button}
  </button>
  {#if mode === 'person'}
    <div class="card others">
      {#if spaces.length}
        <button type="button" class="row" onclick={() => switchTo('channel')}>
          <span class="badge"><Icon name="hash" /></span>
          <span class="text"><span class="title">New channel</span><span class="meta">In {spaces[0].title}{spaces.length > 1 ? ' or another space' : ''}</span></span>
          <Icon name="chevron" size={16} />
        </button>
      {/if}
      <button type="button" class="row" onclick={() => switchTo('space')}>
        <span class="badge copper"><Icon name="people" /></span>
        <span class="text"><span class="title">New space</span><span class="meta">A group with its own channels</span></span>
        <Icon name="chevron" size={16} />
      </button>
    </div>
  {:else}
    <button type="button" class="btn ghost" onclick={() => switchTo('person')}>Back</button>
  {/if}
</form>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 40;
  }
  .sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: var(--kb, 0px);
    z-index: 45;
    background: var(--paper);
    border-radius: 26px 26px 0 0;
    padding: 10px 16px max(calc(24px + env(safe-area-inset-bottom, 0px)), 30px);
    display: grid;
    gap: 12px;
    box-shadow: var(--shadow-lg);
  }
  .grab {
    width: 40px;
    height: 4px;
    border-radius: 4px;
    background: var(--box-line);
    margin: 0 auto;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
    font-size: 1.15rem;
  }
  .iconbtn {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 0;
    background: none;
    color: var(--ink-soft);
    display: grid;
    place-items: center;
  }
  .input {
    min-height: 52px;
    border-radius: 14px;
    border: 1.5px solid var(--teal);
    background: var(--card);
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 14px;
    box-shadow: 0 0 0 4px var(--focus);
    color: var(--ink-subtle);
    font-weight: 700;
  }
  .input.soft {
    border-color: var(--line);
    box-shadow: none;
  }
  .input input,
  select {
    flex: 1;
    border: 0;
    outline: 0;
    background: none;
    font: 600 1.05rem/1 var(--font-ui);
    color: var(--ink);
    min-width: 0;
  }
  select {
    min-height: 46px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--card);
    padding: 0 12px;
  }
  .fine {
    text-align: left;
    margin: 0;
  }
  .others button.row {
    width: 100%;
    border: 0;
    background: none;
    text-align: left;
    color: var(--ink);
  }
  .others button.row + button.row {
    border-top: 1px solid var(--line-soft);
  }
  .badge {
    flex: none;
    width: 38px;
    height: 38px;
    border-radius: 11px;
    display: grid;
    place-items: center;
    background: var(--teal-soft);
    color: var(--teal);
  }
  .badge.copper {
    background: var(--copper-soft);
    color: var(--copper);
  }
</style>
