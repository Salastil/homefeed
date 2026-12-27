<script lang="ts">
	/**
	 * Storyline filters: subjects that never show as storylines. Each is a name with words
	 * attached to it, an on/off button and an optional timer that switches it off, and lists
	 * what it caught in the last 24 hours. Saves on change, sending
	 * only the filters so it can't disturb the settings on the rest of the page.
	 */
	import type { AdminSettings, StorylineFilter } from '$lib/adminTypes';
	import { getStorylineFilterMatches, updateSettings, type StorylineFilterMatches } from '$lib/adminApi';
	import { clock } from '$lib/live.svelte';
	import { until as timeLeft } from '$lib/text';
	import SaveStatus from './SaveStatus.svelte';

	let { settings }: { settings: AdminSettings } = $props();

	// svelte-ignore state_referenced_locally
	let filters = $state<StorylineFilter[]>(settings.storylines.filters.map((f) => ({ ...f, words: [...f.words] })));
	let status = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	let matches = $state<StorylineFilterMatches[]>([]);
	let newName = $state('');
	/** Words being typed, by filter position. */
	let drafts = $state<Record<number, string>>({});

	const matchesOf = (f: StorylineFilter) => matches.find((m) => m.name === f.name);
	const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

	async function loadMatches() {
		try {
			matches = await getStorylineFilterMatches();
		} catch {
			/* keep the last list */
		}
	}
	$effect(() => {
		loadMatches();
	});

	const UNITS = ['hours', 'days', 'weeks', 'months'] as const;
	const left = (iso: string) => {
		const h = Math.floor((Date.parse(iso) - clock.now) / 3_600_000);
		return h >= 48 ? `${Math.floor(h / 24)}d ${h % 24}h` : timeLeft(iso, clock.now);
	};
	/** Sets how long a filter runs. If it's on, the timer starts again from now. */
	function setRunFor(f: StorylineFilter, amount: number, unit: string) {
		const u = UNITS.find((x) => x === unit);
		f.runFor = u ? { amount: Math.min(999, Math.max(1, Math.round(amount) || 1)), unit: u } : null;
		f.until = null;
		save();
	}

	// The server treats a filter as off once its timer runs out; show the same here.
	$effect(() => {
		for (const f of filters) if (f.until && Date.parse(f.until) <= clock.now) ((f.enabled = false), (f.until = null));
	});

	function toggle(f: StorylineFilter) {
		f.enabled = !f.enabled;
		f.until = null; // the server starts the timer
		save();
	}

	// Saves run one after another, so an older list can't land after a newer one.
	let queue: Promise<void> = Promise.resolve();
	let latest = 0;
	function save() {
		const mine = ++latest;
		status = 'saving';
		const body = $state.snapshot(filters);
		queue = queue.then(async () => {
			try {
				const next = await updateSettings({ storylines: { filters: body } });
				// Take the timers the server set, unless something changed here since.
				if (mine === latest) filters = next.storylines.filters;
				status = 'saved';
				setTimeout(() => status === 'saved' && (status = 'idle'), 1500);
				await loadMatches();
			} catch {
				status = 'error';
			}
		});
	}

	const duplicate = $derived(filters.some((f) => same(f.name, newName)));
	function addFilter() {
		const name = newName.replace(/\s+/g, ' ').trim();
		if (name.length < 2 || duplicate) return;
		filters.push({ name, words: [], enabled: true, runFor: null, until: null });
		newName = '';
		save();
	}

	function addWords(i: number) {
		const f = filters[i];
		let added = false;
		for (const raw of (drafts[i] ?? '').split(/[,\n]/)) {
			const w = raw.replace(/\s+/g, ' ').trim();
			if (w.length < 2 || same(w, f.name) || f.words.some((x) => same(x, w))) continue;
			f.words.push(w);
			added = true;
		}
		drafts[i] = '';
		if (added) save();
	}

	function removeWord(i: number, w: string) {
		filters[i].words = filters[i].words.filter((x) => x !== w);
		save();
	}

	function removeFilter(i: number) {
		filters.splice(i, 1);
		drafts = {};
		save();
	}
</script>

<div class="panel">
	<div class="head"><span class="panel-title">Storyline filters</span><SaveStatus {status} /></div>
	<p class="hint">
		Subjects you don't want as storylines. A storyline is hidden when its name contains the filter or one of its words, or
		when at least half of its updates mention one. Its articles still appear in their columns, and tracked items are never
		filtered. A filter with a time set switches itself off when that runs out.
	</p>

	{#each filters as f, i (f.name)}
		{@const hit = matchesOf(f)}
		<div class="filter" class:off={!f.enabled}>
			<div class="top">
				<b class="name">{f.name}{#if !f.enabled}<em>off</em>{/if}</b>
				{#if f.enabled && f.until}<span class="left">turns off in {left(f.until)}</span>{/if}
				<span class="run">
					{#if f.runFor}
						<input
							type="number"
							min="1"
							max="999"
							aria-label="How long {f.name} runs"
							value={f.runFor.amount}
							onchange={(e) => {
								setRunFor(f, e.currentTarget.valueAsNumber, f.runFor!.unit);
								e.currentTarget.value = String(f.runFor!.amount);
							}}
						/>
					{/if}
					<select aria-label="Timer for {f.name}" value={f.runFor?.unit ?? ''} onchange={(e) => setRunFor(f, f.runFor?.amount ?? 1, e.currentTarget.value)}>
						<option value="">Until I disable it</option>
						{#each UNITS as u (u)}<option value={u}>{f.runFor ? (f.runFor.amount === 1 ? u.slice(0, -1) : u) : `For a number of ${u}`}</option>{/each}
					</select>
				</span>
				<button class="onoff" onclick={() => toggle(f)}>{f.enabled ? 'Disable' : 'Enable'}</button>
				<button class="del" onclick={() => removeFilter(i)}>Delete</button>
			</div>
			<div class="words">
				{#each f.words as w (w)}
					<span class="word">{w}<button aria-label="Remove {w}" onclick={() => removeWord(i, w)}>×</button></span>
				{/each}
				<input
					aria-label="Add words to {f.name}"
					placeholder="Add words, separated by commas"
					maxlength="600"
					bind:value={drafts[i]}
					onkeydown={(e) => {
						if (e.key !== 'Enter' || e.isComposing) return;
						e.preventDefault();
						addWords(i);
					}}
					onblur={() => addWords(i)}
				/>
			</div>
			{#if hit}
				{#if hit.storylines.length}
					<details>
						<summary>{f.enabled ? 'Hid' : 'Would have hidden'} {hit.storylines.length} {hit.storylines.length === 1 ? 'storyline' : 'storylines'} in the last 24 hours</summary>
						<ul>
							{#each hit.storylines as s (s.id)}
								<li><a href="/storyline/{s.id}">{s.tag || s.label}</a> <span>{s.itemCount} updates · {s.label}</span></li>
							{/each}
						</ul>
					</details>
				{:else}
					<p class="none">No matching storylines in the last 24 hours</p>
				{/if}
			{/if}
		</div>
	{/each}

	<form class="add" onsubmit={(e) => (e.preventDefault(), addFilter())}>
		<input aria-label="New filter" placeholder="New filter, e.g. Israel" maxlength="60" bind:value={newName} />
		<button type="submit" disabled={newName.trim().length < 2 || duplicate}>Add filter</button>
	</form>
	{#if duplicate}<p class="none">There is already a filter with that name.</p>{/if}
</div>

<style>
	.panel {
		background: var(--surface-1);
		border-radius: 12px;
		padding: 16px;
		margin-bottom: 14px;
	}
	.head,
	.top {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.head {
		justify-content: space-between;
	}
	.panel-title {
		font-size: 13px;
		font-weight: 500;
	}
	.hint {
		font-size: 12px;
		line-height: 1.5;
		color: var(--text-secondary);
		margin: 4px 0 12px;
	}
	.filter {
		border: 1px solid var(--border);
		border-radius: 9px;
		background: var(--surface-2);
		padding: 10px 12px;
		margin-bottom: 10px;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
		font-size: 14px;
		font-weight: 500;
	}
	.name em {
		margin-left: 8px;
		font-size: 11.5px;
		font-style: normal;
		font-weight: 400;
	}
	.off .name,
	.off .word {
		opacity: 0.55;
	}
	.top {
		flex-wrap: wrap;
	}
	.run {
		display: flex;
		gap: 6px;
	}
	.run input {
		width: 64px;
		font-size: 12px;
	}
	.top select {
		width: auto;
		font-size: 12px;
	}
	.left {
		font-size: 11.5px;
		color: var(--text-muted);
	}
	.onoff,
	.del {
		font-size: 12px;
		padding: 3px 8px;
	}
	.words {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-top: 8px;
	}
	.word {
		display: inline-flex;
		align-items: center;
		max-width: 100%;
		overflow-wrap: anywhere;
		font-size: 12px;
		border: 1px solid var(--border);
		border-radius: 6px;
		padding-left: 8px;
		background: var(--surface-1);
	}
	.word button {
		border: none;
		background: transparent;
		color: var(--text-muted);
		padding: 3px 8px;
		font-size: 14px;
		line-height: 1;
	}
	.word button:hover {
		color: var(--text-danger);
	}
	.words input {
		flex: 1 1 210px;
		width: auto;
		min-width: 0;
		font-size: 12px;
	}
	details,
	.none {
		font-size: 11.5px;
		color: var(--text-muted);
		margin: 8px 0 0;
	}
	summary {
		cursor: pointer;
	}
	ul {
		list-style: none;
		margin: 6px 0 0;
		padding: 0;
	}
	li {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		padding: 2px 0;
	}
	li a {
		color: var(--text-primary);
	}
	.add {
		display: flex;
		gap: 8px;
	}
	.add input {
		flex: 1;
		min-width: 0;
	}
	@media (max-width: 760px) {
		.top {
			gap: 8px;
		}
		.name {
			flex-basis: 100%;
		}
	}
</style>
