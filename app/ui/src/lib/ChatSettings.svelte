<script lang="ts">
  // Design screen 9: what this chat notifies about, saving its photos to the
  // phone (off by default), its people, renaming a channel, adding someone
  // to the space. Settings stay on this phone; a rename reaches everyone.
  import Icon from './Icon.svelte';
  import { call, inBrowser, chatName, type Chat } from './backend.ts';

  let {
    chat,
    spaceTitle,
    onclose,
    onchanged,
    onleft,
  }: {
    chat: Chat;
    spaceTitle: string | null;
    onclose: () => void;
    onchanged: (chat: Chat) => void;
    onleft: () => void;
  } = $props();

  let confirmLeave = $state(false);

  async function leave() {
    if (!chat.space) return;
    busy = true;
    note = '';
    try {
      await call('leave_chat', { chat: chat.space });
      onleft();
    } catch (e) {
      note = (e as { message?: string })?.message ?? "Couldn't leave.";
      busy = false;
    }
  }

  let members = $state<string[]>([]);
  let waitingFor = $state<string[]>([]);
  // Only your own handle in it: leaving deletes it.
  const alone = $derived(members.length <= 1);
  let renaming = $state(false);
  let title = $state('');
  let invite = $state('');
  let busy = $state(false);
  let note = $state('');
  const channel = $derived(chat.kind === 'channel');

  $effect(() => {
    if (channel && chat.space) call('members', { space: chat.space }).then((m) => (members = m)).catch(() => {});
    const group = channel ? chat.space : chat.kind === 'dm' ? chat.id : null;
    if (group) call('waiting', { chat: group }).then((w) => (waitingFor = w)).catch(() => {});
  });

  async function setNotify(mode: string) {
    await call('set_notify', { chat: chat.id, mode });
    onchanged({ ...chat, notify: mode });
  }

  async function setSave(on: boolean) {
    await call('set_save_photos', { chat: chat.id, on });
    onchanged({ ...chat, save_photos: on });
  }

  async function rename(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      onchanged(await call('rename', { chat: chat.id, title }));
      renaming = false;
    } catch (e) {
      note = (e as { message?: string })?.message ?? "Couldn't rename it.";
    } finally {
      busy = false;
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!chat.space) return;
    busy = true;
    note = '';
    try {
      const who = invite.trim().replace('@', '');
      const added = await call('invite', { space: chat.space, handle: invite });
      members = await call('members', { space: chat.space });
      waitingFor = await call('waiting', { chat: chat.space });
      note = added
        ? `@${who} is in ${spaceTitle ?? 'the space'} now, in every channel.`
        : `@${who} hasn't installed vChat yet. They'll be added to ${spaceTitle ?? 'the space'} when they do: send them vchat.crowdersoup.com/app.`;
      invite = '';
    } catch (e) {
      note = (e as { message?: string })?.message ?? "Couldn't add them.";
    } finally {
      busy = false;
    }
  }
</script>

<div class="panel" role="dialog" aria-label="Chat settings">
  <header class="bar">
    <button class="iconbtn" onclick={onclose} aria-label="Back"><Icon name="back" /></button>
    <div>
      <h1>{channel ? `# ${chat.title}` : chatName(chat)}</h1>
      <span class="sub">{channel ? spaceTitle : chat.peer_handle ? `@${chat.peer_handle}` : ''}</span>
    </div>
  </header>
  <div class="body">
    <div class="section">Notify me about</div>
    <div class="seg" role="radiogroup" aria-label="Notify me about">
      {#each [['all', 'Everything'], ['mentions', 'Mentions'], ['none', 'Nothing']] as [mode, label] (mode)}
        <button role="radio" aria-checked={chat.notify === mode} class:on={chat.notify === mode} onclick={() => setNotify(mode)}>{label}</button>
      {/each}
    </div>
    {#if !inBrowser}
    <div class="card">
      <label class="row">
        <span class="text">
          <span class="title">Save photos to phone</span>
          <span class="meta">New photos here go to your gallery, which may back them up unencrypted.</span>
        </span>
        <input type="checkbox" class="toggle" checked={chat.save_photos} onchange={(e) => setSave(e.currentTarget.checked)} />
      </label>
    </div>
    {/if}

    {#if !channel && waitingFor.length}
      <p class="note">@{waitingFor[0]} hasn't installed vChat yet. They join this chat when they do; messages from before then won't reach them.</p>
    {/if}
    {#if channel}
      <div class="section">People in {spaceTitle ?? 'the space'}</div>
      <div class="card">
        {#each members as handle (handle)}
          <div class="row">
            <span class="av">{handle.slice(0, 1).toUpperCase()}</span>
            <span class="text"><span class="title">@{handle}</span></span>
          </div>
        {/each}
        {#each waitingFor as handle (handle)}
          <div class="row">
            <span class="av">{handle.slice(0, 1).toUpperCase()}</span>
            <span class="text"><span class="title">@{handle}</span><span class="meta">Invited: joins when they install vChat</span></span>
          </div>
        {/each}
        <form class="row" onsubmit={add}>
          <span class="text">
            <input bind:value={invite} placeholder="@handle" autocapitalize="off" autocomplete="off" spellcheck="false" aria-label="Add someone (handle)" />
          </span>
          <button class="btn small" disabled={busy || !invite.trim()}>Add</button>
        </form>
      </div>
      <div class="section">Channel</div>
      <div class="card">
        {#if renaming}
          <form class="row" onsubmit={rename}>
            <span class="text"><input bind:value={title} aria-label="New name" /></span>
            <button class="btn small" disabled={busy || !title.trim()}>Rename</button>
          </form>
        {:else}
          <button class="row" onclick={() => ((title = chat.title ?? ''), (renaming = true))}>
            <span class="text"><span class="title">Rename</span></span><Icon name="edit" size={18} />
          </button>
        {/if}
        <div class="row">
          <span class="text"><span class="title">End-to-end encrypted</span><span class="meta">{members.length} people. Only they can read it.</span></span>
          <Icon name="lock" size={18} />
        </div>
      </div>
    {/if}
    {#if channel && chat.space}
      <div class="card leave">
        {#if confirmLeave}
          <div class="row">
            <span class="text">
              <span class="title">{alone ? 'Delete' : 'Leave'} {spaceTitle ?? 'this space'}?</span>
              <span class="meta">
                {alone
                  ? "Nobody else is in it. Its channels and messages go from all your devices, for good."
                  : "Its channels and messages go from all your devices. Someone in it can add you back, but you won't get what was said meanwhile."}
              </span>
            </span>
          </div>
          <div class="row pair">
            <button class="btn ghost small" onclick={() => (confirmLeave = false)} disabled={busy}>Cancel</button>
            <button class="btn small danger" onclick={leave} disabled={busy}>
              {busy ? 'Leaving…' : alone ? 'Delete' : 'Leave'}
            </button>
          </div>
        {:else}
          <button class="row" onclick={() => (confirmLeave = true)}>
            <span class="text"><span class="title danger-text">{alone ? 'Delete' : 'Leave'} {spaceTitle ?? 'this space'}</span></span>
          </button>
        {/if}
      </div>
    {/if}
    {#if note}<p class="note copper" role="status">{note}</p>{/if}
  </div>
</div>

<style>
  .leave {
    margin-top: 20px;
  }
  .pair {
    justify-content: flex-end;
    gap: 8px;
  }
  .danger-text {
    color: var(--danger);
  }
  .btn.danger {
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
  }
  .panel {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--paper);
    display: flex;
    flex-direction: column;
    padding-top: max(env(safe-area-inset-top, 0px), 28px);
    overflow-y: auto;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
  }
  .bar h1 {
    margin: 0;
    font-size: 1.2rem;
  }
  .sub {
    font-size: 0.8rem;
    color: var(--ink-subtle);
    font-weight: 600;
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
  .body {
    padding: 0 14px calc(40px + var(--kb, 0px));
    display: grid;
    gap: 12px;
  }
  .seg {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    background: var(--line-soft);
    padding: 4px;
    border-radius: 14px;
  }
  .seg button {
    border: 0;
    background: none;
    padding: 10px 0;
    border-radius: 10px;
    font: 700 0.84rem/1 var(--font-ui);
    color: var(--ink-soft);
  }
  .seg button.on {
    background: var(--card);
    color: var(--teal);
    box-shadow: var(--shadow-sm);
  }
  button.row {
    width: 100%;
    border: 0;
    background: none;
    text-align: left;
    color: var(--ink);
  }
  .card > * + * {
    border-top: 1px solid var(--line-soft);
  }
  .toggle {
    appearance: none;
    width: 44px;
    height: 26px;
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
  .row input:not(.toggle) {
    width: 100%;
    border: 0;
    outline: 0;
    background: none;
    font: 600 1rem/1.4 var(--font-ui);
    color: var(--ink);
  }
  .btn.small {
    width: auto;
    min-height: 36px;
    padding: 0 14px;
    border-radius: 12px;
    font-size: 0.86rem;
    flex: none;
  }
  .av {
    background: var(--coll-plum-soft);
    color: var(--coll-plum);
  }
</style>
