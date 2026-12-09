<script lang="ts">
  // Design screen 15: a task from a message, into vTodo. Assigned to you (the
  // one who tapped); Where remembers the last place used (Inbox the first
  // time); the note says who it came from, never the thread.
  import { onMount, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { call, type VtodoProject, type VtodoWorkspace } from './backend.ts';
  import { fromNote, lastPlace, rememberPlace, type TaskDraft } from './actions.svelte.ts';
  import { isoDate } from './suggest.ts';

  let {
    draft,
    onclose,
    onadded,
    onsignedout,
  }: { draft: TaskDraft; onclose: () => void; onadded: () => void; onsignedout: () => void } = $props();

  // Prefilled once; then it's theirs to edit.
  let title = $state(untrack(() => draft.title));
  let due = $state<string | null>(untrack(() => draft.due));
  let changingDue = $state(false);
  // "workspace:project" ("2:" is that workspace's Inbox).
  let place = $state('');
  let places = $state<{ workspace: VtodoWorkspace; projects: VtodoProject[] }[]>([]);
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let field: HTMLInputElement | undefined = $state();

  const today = () => isoDate(new Date());
  const tomorrow = () => isoDate(new Date(Date.now() + 86_400_000));

  function dueLabel(value: string | null): string {
    if (!value) return 'No due date';
    if (value === today()) return 'Today';
    if (value === tomorrow()) return 'Tomorrow';
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function message(e: unknown, fallback: string) {
    return (e as { message?: string })?.message ?? fallback;
  }

  onMount(async () => {
    setTimeout(() => field?.focus(), 50);
    try {
      const workspaces = await call('vtodo_workspaces');
      places = await Promise.all(
        workspaces.map(async (workspace) => ({
          workspace,
          projects: await call('vtodo_projects', { workspace: workspace.id }).catch(() => []),
        })),
      );
      const last = lastPlace();
      const fits =
        last &&
        places.some(
          (p) => p.workspace.id === last.workspace && (last.project === null || p.projects.some((x) => x.id === last.project)),
        );
      if (fits) place = `${last!.workspace}:${last!.project ?? ''}`;
      else if (places.length) place = `${places[0].workspace.id}:`;
      if (!places.length) error = "Your vTodo has nowhere you can add tasks.";
    } catch (e) {
      const text = message(e, "Couldn't load your vTodo.");
      if (text.includes('Connect it')) onsignedout();
      else error = text;
    } finally {
      loading = false;
    }
  });

  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!title.trim() || !place) return;
    error = '';
    busy = true;
    const [workspace, project] = place.split(':');
    try {
      await call('vtodo_add_task', {
        workspace: Number(workspace),
        project: project ? Number(project) : null,
        title: title.trim(),
        notes: fromNote(draft.from),
        due,
      });
      rememberPlace(Number(workspace), project ? Number(project) : null);
      onadded();
    } catch (e) {
      const text = message(e, "Couldn't add it.");
      if (text.includes('Connect it')) onsignedout();
      else error = text;
    } finally {
      busy = false;
    }
  }
</script>

<div class="scrim" onclick={onclose} role="presentation"></div>
<form class="sheet" onsubmit={add} aria-label="Add to vTodo">
  <div class="grab"></div>
  <div class="head">
    <span class="vtodo-dot"><Icon name="checkbox" /></span>
    <h2>Add to vTodo</h2>
    <button type="button" class="iconbtn" onclick={onclose} aria-label="Close"><Icon name="close" /></button>
  </div>
  <label class="field2">
    <span class="label">Task</span>
    <input class="box" bind:this={field} bind:value={title} maxlength="500" aria-label="Task" />
  </label>
  <div class="field2">
    <span class="label">Due</span>
    <div class="box">
      <Icon name="calendar" size={16} /><span class="grow">{dueLabel(due)}</span>
      <button type="button" class="small" onclick={() => (changingDue = !changingDue)}>{changingDue ? 'Done' : 'Change'}</button>
    </div>
    {#if changingDue}
      <div class="picks">
        <button type="button" class:on={due === today()} onclick={() => (due = today())}>Today</button>
        <button type="button" class:on={due === tomorrow()} onclick={() => (due = tomorrow())}>Tomorrow</button>
        <input type="date" aria-label="Pick a date" value={due ?? ''} onchange={(e) => (due = (e.currentTarget as HTMLInputElement).value || null)} />
        <button type="button" class:on={!due} onclick={() => (due = null)}>None</button>
      </div>
    {/if}
  </div>
  <label class="field2">
    <span class="label">Where</span>
    <span class="box select">
      <Icon name="folder" size={16} />
      <select bind:value={place} aria-label="Where" disabled={loading}>
        {#if loading}<option value="">Loading…</option>{/if}
        {#each places as p (p.workspace.id)}
          <optgroup label={p.workspace.name}>
            <option value="{p.workspace.id}:">{p.workspace.name} · Inbox</option>
            {#each p.projects as project (project.id)}
              <option value="{p.workspace.id}:{project.id}">{p.workspace.name} · {project.name}</option>
            {/each}
          </optgroup>
        {/each}
      </select>
      <Icon name="chevron-down" size={16} />
    </span>
  </label>
  <div class="from"><Icon name="chat" size={16} />Note: “{fromNote(draft.from)}”</div>
  {#if error}<p class="note error" role="alert">{error}</p>{/if}
  <button class="btn" type="submit" disabled={busy || loading || !title.trim() || !place}>
    {busy ? 'Adding…' : 'Add task'}
  </button>
</form>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 50;
  }
  .sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: var(--kb, 0px);
    z-index: 55;
    background: var(--paper);
    border-radius: 26px 26px 0 0;
    padding: 10px 16px max(calc(24px + env(safe-area-inset-bottom, 0px)), 30px);
    display: grid;
    gap: 12px;
    box-shadow: var(--shadow-lg);
    max-width: 640px;
    margin: 0 auto;
    max-height: calc(100vh - var(--kb, 0px) - 40px);
    overflow-y: auto;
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
    gap: 10px;
  }
  h2 {
    flex: 1;
    margin: 0;
    font-size: 1.1rem;
  }
  .vtodo-dot {
    width: 38px;
    height: 38px;
    border-radius: 11px;
    display: grid;
    place-items: center;
    background: var(--marigold-soft);
    color: var(--marigold-ink);
    flex: none;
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
  .field2 {
    display: grid;
    gap: 6px;
  }
  .label {
    font: 800 0.7rem/1 var(--font-ui);
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--ink-subtle);
  }
  .box {
    min-height: 48px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--card);
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 14px;
    font: 650 1rem/1.3 var(--font-ui);
    color: var(--ink);
    width: 100%;
  }
  input.box {
    outline: none;
  }
  input.box:focus {
    border: 1.5px solid var(--teal);
    box-shadow: 0 0 0 4px var(--focus);
  }
  .box :global(svg) {
    color: var(--ink-soft);
  }
  /* The small icons in the fields and the note (mockup 15). */
  .box :global(svg.i),
  .from :global(svg.i) {
    width: 16px;
    height: 16px;
  }
  .grow {
    flex: 1;
  }
  .small {
    border: 0;
    background: none;
    color: var(--ink-subtle);
    font: 600 0.8125rem/1 var(--font-ui);
    padding: 8px 0 8px 8px;
  }
  .select {
    position: relative;
  }
  .select select {
    flex: 1;
    min-width: 0;
    min-height: 46px;
    border: 0;
    background: none;
    font: inherit;
    color: inherit;
    -webkit-appearance: none;
    appearance: none;
    outline: none;
  }
  .picks {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .picks button,
  .picks input {
    min-height: 38px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--ink-soft);
    font: 650 0.875rem/1 var(--font-ui);
  }
  .picks .on {
    border-color: var(--teal);
    background: var(--teal-soft);
    color: var(--teal-strong);
  }
  .from {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 10px 12px;
    border-radius: 14px;
    background: var(--line-soft);
    font-size: 0.875rem;
    color: var(--ink-soft);
    font-weight: 600;
  }
</style>
