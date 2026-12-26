<script lang="ts">
  import { onMount } from 'svelte';
  import ChatList from '#lib/ChatList.svelte';
  import ChatSettings from '#lib/ChatSettings.svelte';
  import PhotoViewer from '#lib/PhotoViewer.svelte';
  import Conversation from '#lib/Conversation.svelte';
  import Icon from '#lib/Icon.svelte';
  import Logo from '#lib/Logo.svelte';
  import NewChat from '#lib/NewChat.svelte';
  import OwnDevices from '#lib/OwnDevices.svelte';
  import QrCode from '#lib/QrCode.svelte';
  import ShareTo from '#lib/ShareTo.svelte';
  import SuggestSwitch from '#lib/SuggestSwitch.svelte';
  import VtodoRow from '#lib/VtodoRow.svelte';
  import { forgetSuggestions } from '#lib/actions.svelte.ts';
  import { TEXT_SIZES, phoneScale, setTextSize, textSize } from '#lib/textSize.ts';
  import {
    badge,
    browserName,
    call,
    deviceName,
    inBrowser,
    install,
    onChanged,
    onInstallable,
    onTaken,
    onTyping,
    setShowTyping,
    showTyping,
    typingName,
    useHere,
    type Typing,
    type Chat,
    type Draft,
    type ChatSummary,
    type LinkStatus,
    type Message,
    type PushStatus,
    type SignInStarted,
    type Status,
    sharedPhoto,
  } from '#lib/backend.ts';

  // Sign in (design screen 1), then Chats (3), New (4), a DM (5) and You (14).
  let status = $state<Status | null>(null);
  let waiting = $state<SignInStarted | null>(null);
  let busy = $state(false);
  let error = $state('');
  let tab = $state<'chats' | 'you'>('chats');
  let openChat = $state<Chat | null>(null);
  let newChat = $state(false);
  let summaries = $state<ChatSummary[]>([]);
  let spaces = $state<Chat[]>([]);
  let settingsOpen = $state(false);
  let viewing = $state<{ message: Message; index: number } | null>(null);
  let platform = $state<string>('android');
  let link = $state<LinkStatus | null>(null);
  let linkBusy = $state('');
  let wide = $state(false);
  const desktop = $derived(platform !== 'android' && platform !== 'ios');
  /** What to call the thing this runs on. */
  const thing = $derived(inBrowser ? 'browser' : desktop ? 'computer' : 'phone');
  /** Browser app: stay signed in after the tab closes. */
  let remember = $state(true);
  let messages = $state<Message[]>([]);
  let syncError = $state('');
  let confirmSignOut = $state(false);
  let push = $state<PushStatus | null>(null);
  let testNote = $state('');
  let size = $state(typeof localStorage === 'undefined' ? 1 : textSize());
  // Shared from another app: waiting for a chat to be picked (sharing), or
  // headed for the open chat's composer (draft).
  type Sharing = { text: string; photos: string[]; note: string };
  let sharing = $state<Sharing | null>(null);
  let draft = $state<Draft | null>(null);

  let shareTyping = $state(showTyping());
  function pickShareTyping(on: boolean) {
    shareTyping = on;
    setShowTyping(on);
  }

  // Who's typing where (chat id → handle), from the server's live signal.
  // Gone 6 s after the last one, or when a message from them arrives.
  let typing = $state<Record<string, string>>({});
  // The newest message in each chat when they started: a newer one from them ends it.
  const typingSince: Record<string, string | null> = {};
  const typingTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  function stopTyping(chat: string) {
    clearTimeout(typingTimers[chat]);
    delete typingTimers[chat];
    delete typingSince[chat];
    if (chat in typing) {
      const { [chat]: _, ...rest } = typing;
      typing = rest;
    }
  }
  function clearAllTyping() {
    Object.values(typingTimers).forEach(clearTimeout);
    for (const chat of Object.keys(typingTimers)) delete typingTimers[chat];
    for (const chat of Object.keys(typingSince)) delete typingSince[chat];
    typing = {};
  }
  function heardTyping(t: Typing) {
    if (status?.state !== 'signed_in' || t.handle.toLowerCase() === status.user.handle.toLowerCase()) return;
    // Someone new typing here: their message is the one to wait for, from now.
    if (typing[t.chat]?.toLowerCase() !== t.handle.toLowerCase()) {
      typingSince[t.chat] = summaries.find((s) => s.chat.id === t.chat)?.last?.id ?? null;
    }
    typing = { ...typing, [t.chat]: t.handle };
    clearTimeout(typingTimers[t.chat]);
    typingTimers[t.chat] = setTimeout(() => stopTyping(t.chat), 6000);
  }
  function messageEndsTyping() {
    for (const [chat, handle] of Object.entries(typing)) {
      const last = summaries.find((s) => s.chat.id === chat)?.last;
      if (last && !last.outgoing && last.id !== typingSince[chat] && last.sender_handle.toLowerCase() === handle.toLowerCase()) {
        stopTyping(chat);
      }
    }
  }
  function pickSize(value: number) {
    size = value;
    setTextSize(value);
  }

  const signedIn = $derived(status?.state === 'signed_in');

  async function refreshPush() {
    if (status?.state === 'signed_in') push = await call('push_status');
  }

  async function reload() {
    if (status?.state !== 'signed_in') return;
    try {
      [summaries, spaces] = await Promise.all([call('chats'), call('spaces')]);
      messageEndsTyping();
      call('link_status').then((l) => (link = l)).catch(() => {});
      if (openChat) {
        const fresh = summaries.find((s) => s.chat.id === openChat!.id);
        if (fresh) {
          openChat = fresh.chat;
          // Loading them marks them read: not while nobody can see them (a
          // computer keeps listening when hidden, or You covers the chat).
          // Showing it again reloads.
          if (!(desktop && document.hidden) && !(wide && tab === 'you')) {
            messages = await call('messages', { chat: fresh.chat.id });
            summaries = summaries.map((s) => (s.chat.id === fresh.chat.id ? { ...s, unread: 0 } : s));
          }
        } else {
          // Left (on another of your devices).
          openChat = null;
          settingsOpen = false;
          viewing = null;
        }
      }
      syncError = '';
    } catch (e) {
      syncError = (e as { message?: string })?.message ?? '';
      if (syncError.includes('signed out')) status = await call('status');
    }
  }

  /** A tapped notification asked to open a chat. */
  async function openFromNotification() {
    if (status?.state !== 'signed_in') return;
    const chat = await call('take_open_chat');
    if (!chat) return;
    await reload();
    tab = 'chats';
    newChat = false;
    await open(chat);
  }

  /** Something was shared into vChat (Android's share sheet): straight to
   * the chat picked there, else ask which chat. The photos load once it's
   * in the composer, one at a time. */
  let takingShare = false;
  async function openFromShare() {
    // Start and coming to the front can both ask at once.
    if (status?.state !== 'signed_in' || takingShare) return;
    takingShare = true;
    try {
      const shared = await call('take_share').catch(() => null);
      if (!shared) return;
      const note =
        shared.skipped === 0
          ? ''
          : shared.skipped === 1
            ? "One photo was too big (over 15 MB, or 25 MB in all) or couldn't be read, so it was left out."
            : `${shared.skipped} photos were too big (over 15 MB each, or 25 MB in all) or couldn't be read, so they were left out.`;
      tab = 'chats';
      newChat = false;
      if (!shared.text && !shared.photos.length) {
        syncError = note;
        return;
      }
      const content = { text: shared.text, photos: shared.photos, note };
      if (shared.chat && summaries.some((s) => s.chat.id === shared.chat)) await shareTo(shared.chat, content);
      else sharing = content;
    } finally {
      takingShare = false;
    }
  }

  /** A keyboard inserted a picture (Gboard's GIF button; Kotlin's
   * RichContent): into the open chat's tray, like a share. With no chat
   * open there's nowhere for it, so it's read (and so deleted) and dropped. */
  async function takeReceived() {
    if (status?.state !== 'signed_in') return;
    const photos = await call('take_received').catch(() => [] as string[]);
    if (!photos.length) return;
    if (openChat) draft = { chat: openChat.id, text: '', photos, note: '' };
    else for (const path of photos) sharedPhoto(path).catch(() => {});
  }

  async function shareTo(chatId: string, content: Sharing) {
    sharing = null;
    draft = { chat: chatId, ...content };
    await open(chatId);
  }

  /** "Send to…" closed: its photos are deleted. */
  function cancelShare() {
    sharing = null;
    call('drop_share').catch(() => {});
  }

  function setLive(on: boolean) {
    // A computer has no push: it keeps listening while the app runs.
    if (status?.state === 'signed_in') call('set_live', { on: on || desktop }).catch(() => {});
  }

  async function approve(id: string) {
    linkBusy = id;
    try {
      await call('approve_device', { device: id });
      link = await call('link_status');
    } catch (e) {
      syncError = (e as { message?: string })?.message ?? "Couldn't add the device.";
    } finally {
      linkBusy = '';
    }
  }

  async function reject(id: string) {
    linkBusy = id;
    try {
      await call('reject_device', { device: id });
      link = await call('link_status');
    } finally {
      linkBusy = '';
    }
  }

  // Browser app: another tab took over; this one stops.
  onMount(() => onTaken(() => (status = { state: 'elsewhere' })));
  let taking = $state(false);
  async function takeOver() {
    taking = true;
    try {
      await useHere();
      status = await call('refresh');
      await reload();
      await refreshPush();
      setLive(true);
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't open it here.";
    } finally {
      taking = false;
    }
  }

  // Browser app: the browser offers to install it as an app.
  let canInstall = $state(false);
  onMount(() => onInstallable((can) => (canInstall = can)));

  // Browser app: unread messages, in the tab's title and on the installed
  // app's icon.
  const unread = $derived(status?.state === 'signed_in' ? summaries.reduce((n, s) => n + s.unread, 0) : 0);
  $effect(() => {
    if (inBrowser) document.title = unread ? `(${unread}) vChat` : 'vChat';
    badge(unread);
  });

  onMount(() => {
    const media = window.matchMedia('(min-width: 900px)');
    const onWidth = () => (wide = media.matches);
    onWidth();
    media.addEventListener('change', onWidth);
    return () => media.removeEventListener('change', onWidth);
  });

  onMount(() => {
    // Listeners are set up after awaits: if the page went away meanwhile,
    // drop them as soon as they exist instead of leaking them.
    let cancelled = false;
    const unlisten: (() => void)[] = [];
    const keep = (off: () => void) => (cancelled ? off() : unlisten.push(off));
    (async () => {
      platform = await call('platform');
      status = await call('status');
      if (status.state === 'signed_in') status = await call('refresh');
      keep(await onChanged(reload));
      keep(await onTyping(heardTyping));
      if (cancelled) return;
      await reload();
      await refreshPush();
      setLive(document.visibilityState === 'visible');
      await openFromNotification();
      await openFromShare();
    })();
    // On screen: a live connection to the server. Hidden: close it, so
    // push notifications take over.
    const onVisible = () => {
      const visible = document.visibilityState === 'visible';
      setLive(visible);
      if (visible) {
        refreshPush();
        reload().then(openFromNotification).then(openFromShare);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    const onReceived = () => void takeReceived();
    window.addEventListener('vchat-received-content', onReceived);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('vchat-received-content', onReceived);
      unlisten.forEach((off) => off());
      clearAllTyping();
    };
  });

  async function signIn() {
    error = '';
    busy = true;
    try {
      waiting = await call('sign_in_start', {
        name: inBrowser ? browserName() : deviceName(),
        remember,
      });
    } catch (e) {
      error = (e as { message?: string })?.message ?? "Couldn't start signing in.";
      busy = false;
      return;
    }
    busy = false;
    const result = await call('sign_in_wait').catch((e: { message?: string }) => {
      error = e?.message ?? "Couldn't sign in.";
      return { result: 'cancelled' as const };
    });
    waiting = null;
    if (result.result === 'signed_in') {
      status = await call('status');
      tab = 'chats';
      await reload();
      await refreshPush();
      setLive(true);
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
    forgetSuggestions();
    busy = false;
    confirmSignOut = false;
    openChat = null;
    clearAllTyping();
    summaries = [];
    spaces = [];
    messages = [];
  }

  async function enablePush() {
    push = await call('push_enable');
    setTimeout(refreshPush, 1500);
  }

  async function testPush() {
    testNote = '';
    try {
      const r = await call('push_test', { delay: 15 });
      testNote = r.push
        ? `Coming in ${r.scheduled_in} seconds. Swipe vChat away now and lock your phone.`
        : "The server doesn't know where to reach this phone yet. Tap Allow notifications, then try again.";
    } catch (e) {
      testNote = (e as { message?: string })?.message ?? "Couldn't ask for a test.";
    }
  }

  async function open(chatId: string) {
    const summary = summaries.find((s) => s.chat.id === chatId);
    openChat = summary?.chat ?? null;
    settingsOpen = false;
    messages = openChat ? await call('messages', { chat: chatId }) : [];
    if (openChat) call('opened_chat', { chat: chatId }).catch(() => {});
    summaries = summaries.map((s) => (s.chat.id === chatId ? { ...s, unread: 0 } : s));
  }

  async function started(chat: Chat) {
    newChat = false;
    tab = 'chats';
    await reload();
    if (!summaries.some((s) => s.chat.id === chat.id)) {
      summaries = [{ chat, last: null, unread: 0, space_title: null }, ...summaries];
    }
    await open(chat.id);
  }

  function sent(message: Message) {
    messages = [...messages, message];
  }

  function spaceTitle(chat: Chat | null): string | null {
    return chat?.space ? (spaces.find((s) => s.id === chat.space)?.title ?? null) : null;
  }

  function changed(chat: Chat) {
    openChat = chat;
    summaries = summaries.map((s) => (s.chat.id === chat.id ? { ...s, chat } : s));
  }

  // Android's back button / gesture closes the photo, then settings, then the chat.
  onMount(() => {
    const onPop = () => {
      if (viewing) viewing = null;
      else if (settingsOpen) settingsOpen = false;
      else if (openChat) openChat = null;
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  });
  $effect(() => {
    if (openChat && history.state?.chat !== openChat.id) history.pushState({ chat: openChat.id }, '');
  });
  function pushLayer(layer: string) {
    history.pushState({ chat: openChat?.id, layer }, '');
  }
</script>

{#snippet linking()}
  {#if link?.awaiting}
    <div class="note teal link">
      <div>
        <b>Approve this {thing} on your other device</b>
        <p>Open vChat where you're already signed in. It will ask about this {thing}: check it shows</p>
        <p class="code-inline">{link.code}</p>
      </div>
    </div>
  {/if}
  {#each link?.pending ?? [] as device (device.id)}
    <div class="note copper link">
      <div>
        <b>New device signed in as you</b>
        <p>{device.name}{device.platform ? ` (${device.platform === 'web' ? 'browser' : device.platform})` : ''}. Approve it only if it shows</p>
        <p class="code-inline">{device.code}</p>
        <p class="small">It gets your chats from now on, not their history.</p>
        <div class="pair">
          <button class="btn ghost small" onclick={() => reject(device.id)} disabled={!!linkBusy}>Not me</button>
          <button class="btn small" onclick={() => approve(device.id)} disabled={!!linkBusy}>
            {linkBusy === device.id ? 'Adding…' : 'Approve'}
          </button>
        </div>
      </div>
    </div>
  {/each}
{/snippet}

{#snippet conversationPane(chat: Chat)}
  <Conversation
    {chat}
    {messages}
    me={status?.state === 'signed_in' ? status.user.handle : ''}
    spaceTitle={spaceTitle(chat)}
    typingName={typing[chat.id] ? typingName(chat, typing[chat.id]) : null}
    onback={() => (wide ? (openChat = null) : history.back())}
    onsent={sent}
    oninfo={() => ((settingsOpen = true), pushLayer('settings'))}
    onphoto={(m, index) => ((viewing = { message: m, index }), pushLayer('photo'))}
    {draft}
    ondraft={() => (draft = null)}
  />
  {#if settingsOpen}
    <ChatSettings
      {chat}
      spaceTitle={spaceTitle(chat)}
      onclose={() => history.back()}
      onchanged={changed}
      onleft={() => {
        settingsOpen = false;
        openChat = null;
        history.go(-2);
        reload();
      }}
    />
  {/if}
  {#if viewing}
    <PhotoViewer message={viewing.message} start={viewing.index} onclose={() => history.back()} />
  {/if}
{/snippet}

<svelte:head>
  {#if inBrowser}
    <link rel="manifest" href="/manifest.json" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  {/if}
</svelte:head>

{#if status === null}
  <div class="screen"></div>
{:else if status.state === 'signed_in' && wide && tab === 'chats'}
  <main class="screen split">
    <aside class="side">
      <header class="appbar">
        <h1>Chats</h1>
        <button class="btn small" onclick={() => (newChat = true)}><Icon name="plus" size={16} />New</button>
        <button class="iconbtn" onclick={() => (tab = 'you')} aria-label="You"><Icon name="user" /></button>
      </header>
      <div class="body">
        {@render linking()}
        {#if syncError}<p class="note copper" role="status">{syncError}</p>{/if}
        <ChatList waiting={!!link?.awaiting} {summaries} {spaces} {typing} me={status.user.handle} onopen={open} onnew={() => (newChat = true)} />
      </div>
    </aside>
    <section class="pane">
      {#if openChat}
        {@render conversationPane(openChat)}
      {:else}
        <div class="placeholder"><Icon name="chat" size={40} /><p>Pick a chat on the left.</p></div>
      {/if}
    </section>
  </main>
{:else if status.state === 'elsewhere'}
  <main class="screen signin">
    <div class="hero">
      <div class="logo"><Logo size={68} /></div>
      <h1>vChat</h1>
      <p>vChat is open in another tab.</p>
      <button class="btn narrow" onclick={takeOver} disabled={taking}>{taking ? 'Opening…' : 'Use here'}</button>
      {#if error}<p class="note error" role="alert">{error}</p>{/if}
    </div>
  </main>
{:else if status.state === 'signed_out'}
  <main class="screen signin">
    <div class="hero">
      <div class="logo"><Logo size={68} /></div>
      <h1>vChat</h1>
      {#if waiting}
        {#if inBrowser}
          <p>Scan this with your phone's camera, and check it shows this code:</p>
          <QrCode text={waiting.link} label="Sign-in link for your phone" />
        {:else}
          <p>Approve this {thing} in the browser. Check it shows this code:</p>
        {/if}
        <div class="code">{waiting.user_code}</div>
        {#if inBrowser}
          <p class="fine">No camera? On your phone, open vchat.crowdersoup.com/link and type the code.</p>
        {/if}
        <p class="fine">Waiting for approval…</p>
      {:else}
        <p>Family chat that only family can read.</p>
      {/if}
    </div>
    <div class="foot">
      {#if error}<p class="note error" role="alert">{error}</p>{/if}
      {#if waiting}
        {#if !inBrowser}
          <button class="btn" onclick={() => waiting && call('open_link', { url: waiting.link })}>
            Open the sign-in page again
          </button>
        {/if}
        <button class="btn ghost" onclick={cancel}>Cancel</button>
      {:else}
        {#if inBrowser}
          <label class="remember">
            <input type="checkbox" class="toggle" bind:checked={remember} />
            <span>
              <b>Remember this computer</b>
              <small>
                {remember
                  ? 'Your chats stay here, encrypted, until you sign out or for 14 days unused.'
                  : 'Nothing is kept: closing the tab signs you out and deletes these chats.'}
              </small>
            </span>
          </label>
        {/if}
        <button class="btn" onclick={signIn} disabled={busy}>
          <Icon name="key" size={18} />{busy ? 'Starting…' : inBrowser ? 'Sign in with your phone' : 'Sign in with vSuite'}
        </button>
        {#if !inBrowser}<p class="fine">Uses your vSuite passkey, same as vJournal</p>{/if}
      {/if}
    </div>
  </main>
{:else if openChat && !(wide && tab === 'you')}
  <main class="screen convo-screen">
    {@render conversationPane(openChat)}
  </main>
{:else}
  <main class="screen app">
    <header class="appbar">
      {#if wide}<button class="iconbtn" onclick={() => ((tab = 'chats'), reload())} aria-label="Back to chats"><Icon name="back" /></button>{/if}
      <h1>{tab === 'chats' ? 'Chats' : 'You'}</h1>
    </header>
    <div class="body">
      {#if tab === 'chats'}
        {@render linking()}
        {#if syncError}<p class="note copper" role="status">{syncError}</p>{/if}
        {#if push?.supported && !push.granted}
          <div class="note copper allow">
            <div>
              <b>Allow notifications</b>
              <p>So you hear about new messages when vChat {inBrowser ? "isn't in front" : 'is closed'}.</p>
            </div>
            <button class="btn small" onclick={enablePush}>Allow</button>
          </div>
        {/if}
        <ChatList waiting={!!link?.awaiting} {summaries} {spaces} {typing} me={status.user.handle} onopen={open} onnew={() => (newChat = true)} />
      {:else}
        <div class="card">
          <div class="row">
            <span class="av">{status.user.display_name.slice(0, 1).toUpperCase()}</span>
            <div class="text">
              <span class="title">{status.user.display_name}</span><span class="meta">@{status.user.handle}</span>
            </div>
          </div>
        </div>
        <div class="section">Reading</div>
        <div class="card">
          <div class="preview">
            <span class="bubble">Can you start the rice? 🍚<span class="t">6:09 PM</span></span>
          </div>
          <div class="sizes" role="radiogroup" aria-label="Text size">
            {#each TEXT_SIZES as option (option.value)}
              <button
                role="radio"
                aria-checked={size === option.value}
                style:font-size="{0.86 * option.value}rem"
                onclick={() => pickSize(option.value)}>{option.label}</button
              >
            {/each}
          </div>
          <div class="row">
            <div class="text">
              <span class="meta wrap">On top of your {thing}'s text size{phoneScale() !== 1 ? ` (${Math.round(phoneScale() * 100)}%)` : ''}.</span>
            </div>
          </div>
        </div>
        <div class="section">Chats</div>
        <div class="card">
          <label class="row">
            <span class="text">
              <span class="title">Show when I'm typing</span>
              <span class="meta wrap">Others see “{status.user.display_name} is typing…”. Never what you type.</span>
            </span>
            <input type="checkbox" class="toggle" checked={shareTyping} onchange={(e) => pickShareTyping(e.currentTarget.checked)} />
          </label>
          {#if !inBrowser}<SuggestSwitch />{/if}
        </div>
        {#if !inBrowser}
          <div class="section">Connected</div>
          <div class="card">
            <VtodoRow />
          </div>
        {/if}
        <div class="section">This {thing}</div>
        <div class="card">
          <div class="row">
            <div class="text">
              <span class="title">{status.device.name}</span>
              <span class="meta wrap">
                {#if inBrowser}
                  {status.remembered
                    ? 'Its chats are kept here, encrypted. Unused for 14 days, it signs itself out.'
                    : 'Nothing is kept on this computer. Closing the tab signs you out.'}
                {:else}
                  Its key never leaves this device. Chats live only here: a new device starts empty.
                {/if}
              </span>
              {#if link}<span class="meta">This device's code: <b>{link.code}</b></span>{/if}
            </div>
          </div>
          {#if canInstall}
            <div class="row">
              <div class="text">
                <span class="title">Install vChat</span>
                <span class="meta wrap">Its own window and icon, like any other app. Same chats, still signed in.</span>
              </div>
              <button class="btn small" onclick={() => install().catch(() => {})}>Install</button>
            </div>
          {/if}
        </div>
        <OwnDevices />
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
                <span class="meta wrap">{inBrowser ? 'While vChat is open in a tab. They say who wrote, never what.' : push.registered ? 'This phone can be woken for new messages' : 'Connecting to vChat…'}</span>
              </div>
            </div>
            {#if !inBrowser}
              <div class="row">
                <div class="text"><span class="title">Test it</span><span class="meta">A notification in 15 seconds, with vChat closed</span></div>
                <button class="btn small" onclick={testPush}>Send</button>
              </div>
            {/if}
          {/if}
        </div>
        {#if testNote}<p class="note copper" role="status">{testNote}</p>{/if}
        {#if confirmSignOut}
          <p class="note copper">
            Sign out of this {thing}? Its chats and key are deleted, and can't be brought back.
          </p>
          <div class="pair">
            <button class="btn ghost" onclick={() => (confirmSignOut = false)}>Keep signed in</button>
            <button class="btn danger" onclick={signOut} disabled={busy}>Sign out</button>
          </div>
        {:else}
          <button class="btn danger" onclick={() => (confirmSignOut = true)}>Sign out of this {thing}</button>
        {/if}
        <p class="fine">vChat 0.1 · M4 · {status.server.replace('https://', '')}</p>
      {/if}
    </div>
    <nav class="bottombar">
      <button aria-current={tab === 'chats' ? 'page' : undefined} onclick={() => (tab = 'chats')}>
        <Icon name="chat" /><span>Chats</span>
      </button>
      <button class="new" onclick={() => (newChat = true)} aria-label="New chat"><Icon name="plus" /></button>
      <button aria-current={tab === 'you' ? 'page' : undefined} onclick={() => (tab = 'you')}>
        <Icon name="user" /><span>You</span>
      </button>
    </nav>
  </main>
{/if}
{#if newChat && signedIn}
  <NewChat {spaces} onclose={() => (newChat = false)} onstarted={started} />
{/if}
{#if sharing && status?.state === 'signed_in'}
  <ShareTo
    {summaries}
    {spaces}
    me={status.user.handle}
    text={sharing.text}
    photos={sharing.photos.length}
    note={sharing.note}
    onpick={(chat) => sharing && shareTo(chat, sharing)}
    onnew={() => (cancelShare(), (newChat = true))}
    onclose={cancelShare}
  />
{/if}

<style>
  .screen {
    /* Old WebViews (Android 12's) report no inset: keep clear of the status bar anyway. */
    padding-top: max(env(safe-area-inset-top, 0px), 28px);
  }
  .split {
    display: grid;
    grid-template-columns: minmax(300px, 380px) 1fr;
    height: 100vh;
    padding-top: 0;
  }
  .split .side {
    border-right: 1px solid var(--line);
    overflow-y: auto;
    padding-top: 12px;
  }
  .split .side .appbar {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .split .side .appbar h1 {
    flex: 1;
  }
  .split .side .body {
    padding-bottom: 24px;
  }
  .split .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100vh;
    padding-top: 12px;
    position: relative;
  }
  .placeholder {
    margin: auto;
    display: grid;
    justify-items: center;
    gap: 8px;
    color: var(--ink-subtle);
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
  .appbar {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .link div {
    flex: 1;
    display: grid;
    gap: 4px;
  }
  .link p {
    margin: 0;
  }
  .code-inline {
    font: 700 1.5rem/1.2 var(--font-mono);
    letter-spacing: 0.08em;
    color: var(--teal-strong);
  }
  .small {
    font-size: 0.82rem;
    color: var(--ink-subtle);
  }
  .convo-screen {
    /* Minus the keyboard (--kb, +layout.svelte), so the composer sits above
       it. 100vh for Android 12's WebView (Chrome 95), which has no dvh; the
       dvh line is behind @supports because a declaration with var() always
       parses, so Chrome 95 would take it and end up with no height at all. */
    height: calc(100vh - var(--kb, 0px));
    min-height: 0;
  }
  @supports (height: 100dvh) {
    .convo-screen {
      height: calc(100dvh - var(--kb, 0px));
    }
  }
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
  .signin {
    padding-top: 0;
  }
  .logo {
    display: grid;
    place-items: center;
    filter: drop-shadow(0 6px 10px rgb(15 118 110 / 0.22));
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
  .narrow {
    width: auto;
    padding: 0 28px;
  }
  .remember {
    display: flex;
    align-items: center;
    gap: 12px;
    width: min(100%, 420px);
    margin: 0 auto 4px;
    text-align: left;
    cursor: pointer;
  }
  .remember span {
    display: grid;
  }
  .remember small {
    color: var(--ink-soft);
  }
  .foot > :global(.btn) {
    max-width: 420px;
    margin: 0 auto;
  }
  .foot {
    padding: 18px 22px 34px;
    display: grid;
    gap: 10px;
  }
  .appbar {
    padding: 12px 16px 8px;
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
  .btn.small {
    width: auto;
    min-height: 38px;
    padding: 0 16px;
    border-radius: 12px;
    font-size: 0.88rem;
    color: var(--on-teal);
    flex: none;
  }
  .allow {
    align-items: center;
    flex-wrap: wrap;
  }
  .preview {
    padding: 14px;
    background: var(--paper);
  }
  .bubble {
    display: inline-flex;
    flex-direction: column;
    max-width: 78%;
    padding: 9px 13px 7px;
    border-radius: 18px;
    border-bottom-left-radius: 6px;
    background: var(--card);
    border: 1px solid var(--edge);
    box-shadow: 0 1px 2px rgb(17 22 29 / 0.08);
    font: 550 1.0625rem/1.45 var(--font-ui);
  }
  .bubble .t {
    align-self: flex-end;
    font-size: 0.8125rem;
    font-weight: 650;
    color: var(--ink-subtle);
  }
  .sizes {
    display: grid;
    /* Three across, stacking when the text is huge. */
    grid-template-columns: repeat(auto-fit, minmax(6.5rem, 1fr));
    gap: 4px;
    margin: 10px 12px 2px;
    padding: 4px;
    border-radius: 14px;
    background: var(--line-soft);
  }
  .sizes button {
    min-height: 40px;
    border: 0;
    border-radius: 10px;
    background: none;
    font-weight: 700;
    color: var(--ink-soft);
  }
  .sizes [aria-checked='true'] {
    background: var(--card);
    color: var(--teal);
    box-shadow: var(--shadow-sm);
  }
  .meta.wrap {
    white-space: normal;
  }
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
  .allow div {
    flex: 1 1 12rem;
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
    width: min(300px, calc(100vw - 32px));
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
    z-index: 30;
  }
  .bottombar button {
    flex: 1 1 0;
    max-width: 90px;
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
  .bottombar .new {
    flex: 0 0 48px;
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: var(--teal);
    color: var(--on-teal);
    box-shadow: var(--shadow-sm);
  }
</style>
