<script lang="ts">
  import { onMount } from 'svelte';
  import { call, deviceName, type PushStatus, type SignInStarted, type Status } from '#lib/backend.ts';

  // M0: sign in (design screen 1), the code while waiting for approval, and a
  // signed-in placeholder for Chats (screen 3) and You (screen 14).
  let status = $state<Status | null>(null);
  let waiting = $state<SignInStarted | null>(null);
  let busy = $state(false);
  let error = $state('');
  let tab = $state<'chats' | 'you'>('chats');
  let confirmSignOut = $state(false);
  let push = $state<PushStatus | null>(null);
  let testNote = $state('');

  async function refreshPush() {
    if (status?.state === 'signed_in') push = await call('push_status');
  }

  onMount(() => {
    (async () => {
      status = await call('status');
      if (status.state === 'signed_in') status = await call('refresh');
      await refreshPush();
    })();
    // Back from Android's permission dialog, or from Settings.
    const onVisible = () => document.visibilityState === 'visible' && refreshPush();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });

  async function enablePush() {
    push = await call('push_enable');
    // The permission dialog answers after this returns; look again shortly.
    setTimeout(refreshPush, 1500);
  }

  async function testPush() {
    testNote = '';
    try {
      const r = await call('push_test', { delay: 15 });
      testNote = r.push
        ? `Coming in ${r.scheduled_in} seconds. Swipe vChat away now and lock your phone.`
        : "Sent, but the server doesn't know where to reach this phone yet. Tap Allow notifications, then try again.";
    } catch (e) {
      testNote = (e as { message?: string })?.message ?? "Couldn't ask for a test.";
    }
  }

  async function signIn() {
    error = '';
    busy = true;
    try {
      waiting = await call('sign_in_start', { name: deviceName() });
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't start signing in.";
      busy = false;
      return;
    }
    busy = false;
    const result = await call('sign_in_wait');
    waiting = null;
    if (result.result === 'signed_in') {
      status = await call('status');
      tab = 'chats';
      await refreshPush();
    } else if (result.result === 'denied') {
      error = "The sign-in wasn't approved.";
    } else if (result.result === 'expired') {
      error = 'The code expired. Try again.';
    }
  }

  async function cancel() {
    await call('sign_in_cancel');
    waiting = null;
  }

  async function signOut() {
    busy = true;
    status = await call('sign_out');
    busy = false;
    confirmSignOut = false;
  }
</script>

{#snippet icon(name: string)}
  <svg class="i" viewBox="0 0 24 24" aria-hidden="true">
    {#if name === 'chat'}
      <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" /><path
        d="M8 10h8M8 13h5"
      />
    {:else if name === 'user'}
      <circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" />
    {:else if name === 'key'}
      <circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M16 7l3 3M19 4l2 2" />
    {:else if name === 'lock'}
      <rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" />
    {/if}
  </svg>
{/snippet}

{#if status === null}
  <div class="screen"></div>
{:else if status.state === 'signed_out'}
  <main class="screen signin">
    <div class="hero">
      <div class="logo">{@render icon('chat')}</div>
      <h1>vChat</h1>
      {#if waiting}
        <p>Approve this phone in the browser. Check it shows this code:</p>
        <div class="code" aria-label="Code">{waiting.user_code}</div>
        <p class="fine">Waiting for approval…</p>
      {:else}
        <p>Family chat that only family can read.</p>
      {/if}
    </div>
    <div class="foot">
      {#if error}<p class="note error" role="alert">{error}</p>{/if}
      {#if waiting}
        <button class="btn" onclick={() => waiting && call('open_link', { url: waiting.link })}>
          Open the sign-in page again
        </button>
        <button class="btn ghost" onclick={cancel}>Cancel</button>
      {:else}
        <button class="btn" onclick={signIn} disabled={busy}>
          {@render icon('key')}{busy ? 'Starting…' : 'Sign in with vSuite'}
        </button>
        <p class="fine">Uses your vSuite passkey, same as vJournal</p>
      {/if}
    </div>
  </main>
{:else}
  <main class="screen app">
    <header class="appbar"><h1>{tab === 'chats' ? 'Chats' : 'You'}</h1></header>
    <div class="body">
      {#if tab === 'chats'}
        <div class="empty">
          <div class="logo small">{@render icon('chat')}</div>
          <h2>You're signed in, {status.user.display_name}.</h2>
          <p>Chats come next: this is the first build of vChat, so it can only sign in for now.</p>
        </div>
        {#if push?.supported && !push.granted}
          <div class="note copper allow">
            <div>
              <b>Allow notifications</b>
              <p>So you hear from Avery when vChat is closed.</p>
            </div>
            <button class="btn small" onclick={enablePush}>Allow</button>
          </div>
        {/if}
        <p class="fine lockline">{@render icon('lock')} Everything here will be end-to-end encrypted</p>
      {:else}
        <div class="card">
          <div class="row">
            <span class="av">{status.user.display_name.slice(0, 1).toUpperCase()}</span>
            <div class="text">
              <span class="title">{status.user.display_name}</span><span class="meta">@{status.user.handle}</span>
            </div>
          </div>
        </div>
        <div class="section">This phone</div>
        <div class="card">
          <div class="row">
            <div class="text">
              <span class="title">{status.device.name}</span><span class="meta">{status.server.replace('https://', '')}</span>
            </div>
          </div>
        </div>
        <div class="section">Notifications</div>
        <div class="card">
          {#if !push?.supported}
            <div class="row"><div class="text"><span class="title">Not on this device yet</span><span class="meta">Notifications come to Android first.</span></div></div>
          {:else if !push.granted}
            <div class="row">
              <div class="text"><span class="title">Off</span><span class="meta">vChat can't notify you</span></div>
              <button class="btn small" onclick={enablePush}>Allow</button>
            </div>
          {:else}
            <div class="row">
              <div class="text">
                <span class="title">On</span>
                <span class="meta">{push.registered ? 'This phone can be woken for new messages' : 'Connecting to vChat…'}</span>
              </div>
            </div>
            <div class="row">
              <div class="text"><span class="title">Test it</span><span class="meta">A notification in 15 seconds, with vChat closed</span></div>
              <button class="btn small" onclick={testPush}>Send</button>
            </div>
          {/if}
        </div>
        {#if testNote}<p class="note copper" role="status">{testNote}</p>{/if}
        {#if confirmSignOut}
          <p class="note copper">
            Sign out of this phone? You'll need to approve it again to sign back in.
          </p>
          <div class="pair">
            <button class="btn ghost" onclick={() => (confirmSignOut = false)}>Keep signed in</button>
            <button class="btn danger" onclick={signOut} disabled={busy}>Sign out</button>
          </div>
        {:else}
          <button class="btn danger" onclick={() => (confirmSignOut = true)}>Sign out of this phone</button>
        {/if}
        <p class="fine">vChat 0.1 · M1</p>
      {/if}
    </div>
    <nav class="bottombar">
      <button aria-current={tab === 'chats' ? 'page' : undefined} onclick={() => (tab = 'chats')}>
        {@render icon('chat')}<span>Chats</span>
      </button>
      <button aria-current={tab === 'you' ? 'page' : undefined} onclick={() => (tab = 'you')}>
        {@render icon('user')}<span>You</span>
      </button>
    </nav>
  </main>
{/if}

<style>
  .signin .hero {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 14px;
    padding: 0 30px;
    background:
      radial-gradient(ellipse 140% 40% at 20% 100%, var(--hill-2) 0 50%, transparent 51%),
      radial-gradient(ellipse 120% 35% at 90% 100%, var(--hill-1) 0 50%, transparent 51%),
      linear-gradient(var(--sky-top), var(--sky-low));
  }
  .logo {
    width: 76px;
    height: 76px;
    border-radius: 24px;
    background: var(--teal);
    color: var(--on-teal);
    display: grid;
    place-items: center;
    box-shadow: var(--shadow-md);
  }
  .logo :global(svg) {
    width: 42px;
    height: 42px;
    stroke-width: 2;
  }
  .logo.small {
    width: 60px;
    height: 60px;
    border-radius: 20px;
  }
  .logo.small :global(svg) {
    width: 32px;
    height: 32px;
  }
  h1 {
    margin: 0;
    font-size: 2rem;
    letter-spacing: -0.03em;
  }
  .hero p {
    margin: 0;
    color: var(--ink-soft);
    font-family: var(--font-read);
    font-size: 1.05rem;
  }
  .code {
    font: 700 2rem/1 var(--font-mono);
    letter-spacing: 0.12em;
    padding: 16px 20px;
    border-radius: 16px;
    background: var(--card);
    border: 1px solid var(--line);
    color: var(--teal-strong);
  }
  .foot {
    padding: 18px 22px 34px;
    display: grid;
    gap: 10px;
  }
  .appbar {
    padding: 16px 16px 8px;
  }
  .appbar h1 {
    font-size: 1.6rem;
  }
  .body {
    flex: 1;
    padding: 0 14px 120px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .empty {
    margin-top: 18vh;
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 10px;
    padding: 0 20px;
  }
  .empty h2 {
    margin: 6px 0 0;
    font-size: 1.2rem;
  }
  .empty p {
    margin: 0;
    color: var(--ink-soft);
  }
  .lockline {
    display: flex;
    gap: 6px;
    justify-content: center;
    align-items: center;
    margin-top: auto;
  }
  .lockline :global(svg) {
    width: 14px;
    height: 14px;
  }
  .btn.small {
    width: auto;
    height: 38px;
    padding: 0 16px;
    border-radius: 12px;
    font-size: 0.88rem;
    flex: none;
  }
  .allow {
    align-items: center;
    margin-top: 18px;
  }
  .allow div {
    flex: 1;
  }
  .allow p {
    margin: 2px 0 0;
    color: var(--ink-soft);
  }
  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .bottombar {
    position: fixed;
    left: 50%;
    bottom: calc(22px + env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    width: min(260px, calc(100vw - 32px));
    height: var(--bar-h);
    border-radius: 32px;
    display: flex;
    align-items: center;
    justify-content: space-around;
    padding: 0 6px;
    background: var(--glass);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-md);
  }
  .bottombar button {
    flex: 1 1 0;
    max-width: 100px;
    height: 54px;
    border-radius: 18px;
    border: 0;
    background: transparent;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    color: var(--ink-soft);
    font: 600 0.7rem/1 var(--font-ui);
  }
  .bottombar [aria-current='page'] {
    color: var(--teal);
    background: var(--teal-soft);
  }
</style>
