<script lang="ts">
	import { onMount } from 'svelte';
	import type { AdminSettings, TwitterAccountPoolKind, TwitterAccountSummary, TwitterRateLimitInfo } from '$lib/adminTypes';
	import {
		addTwitterAccount,
		deleteTwitterAccount,
		getTwitterAccounts,
		importTwitterAccountsFile,
		importTwitterAccountsText,
		resetTwitterAccount,
		updateSettings,
		updateTwitterAccount
	} from '$lib/adminApi';
	import SaveStatus from './SaveStatus.svelte';

	let { settings }: { settings: AdminSettings } = $props();

	// Settings state
	// svelte-ignore state_referenced_locally
	let twitterMediaMode = $state<'self-host' | 'proxy' | 'direct'>(settings.twitterMediaMode ?? 'proxy');
	// svelte-ignore state_referenced_locally
	let twitterUseVxtwitter = $state<boolean>(settings.twitterUseVxtwitter ?? true);
	// svelte-ignore state_referenced_locally
	let twitterRateLimitReserve = $state<number>(settings.twitterRateLimitReserve ?? 2);
	let saveStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	let saveTimer: ReturnType<typeof setTimeout>;

	const mediaModes: { label: string; value: 'self-host' | 'proxy' | 'direct' }[] = [
		{ label: 'Self-host', value: 'self-host' },
		{ label: 'Proxy', value: 'proxy' },
		{ label: 'Direct', value: 'direct' }
	];

	function scheduleSettingsSave() {
		saveStatus = 'saving';
		clearTimeout(saveTimer);
		saveTimer = setTimeout(async () => {
			try {
				await updateSettings({
					twitterMediaMode,
					twitterUseVxtwitter,
					twitterRateLimitReserve: Number(twitterRateLimitReserve) || 0
				});
				saveStatus = 'saved';
				setTimeout(() => (saveStatus = 'idle'), 1500);
			} catch {
				saveStatus = 'error';
			}
		}, 300);
	}

	// Accounts state
	let accounts = $state<TwitterAccountSummary[]>([]);
	let loadingAccounts = $state(true);
	let accountsError = $state('');

	// Add single account form
	let newUsername = $state('');
	let newAuthToken = $state('');
	let newCt0 = $state('');
	let newProxy = $state('');
	let newPool = $state<TwitterAccountPoolKind>('all');
	let adding = $state(false);
	let addMessage = $state<{ text: string; bad?: boolean } | null>(null);

	// Import sessions.jsonl / cookies
	let importText = $state('');
	let importPool = $state<'auto' | TwitterAccountPoolKind>('auto');
	let importing = $state(false);
	let importMessage = $state<{ text: string; bad?: boolean } | null>(null);
	let fileInput: HTMLInputElement | undefined = $state();

	async function loadAccounts() {
		loadingAccounts = true;
		accountsError = '';
		try {
			const res = await getTwitterAccounts();
			accounts = res.accounts;
		} catch (err) {
			accountsError = (err as Error).message;
		} finally {
			loadingAccounts = false;
		}
	}

	onMount(() => {
		loadAccounts();
	});

	async function handleAddAccount() {
		if (!newUsername.trim() || !newAuthToken.trim() || !newCt0.trim()) return;
		adding = true;
		addMessage = null;
		try {
			await addTwitterAccount({
				username: newUsername.trim(),
				authToken: newAuthToken.trim(),
				ct0: newCt0.trim(),
				proxy: newProxy.trim() || null,
				pool: newPool,
				enabled: true
			});
			newUsername = '';
			newAuthToken = '';
			newCt0 = '';
			newProxy = '';
			addMessage = { text: 'Account saved (credentials encrypted at rest).' };
			await loadAccounts();
		} catch (err) {
			addMessage = { text: (err as Error).message, bad: true };
		} finally {
			adding = false;
		}
	}

	async function handleImportText() {
		if (!importText.trim()) return;
		importing = true;
		importMessage = null;
		try {
			const res = await importTwitterAccountsText(importText, importPool);
			accounts = res.accounts;
			importText = '';
			importMessage = {
				text: `Imported ${res.imported}, updated ${res.updated}, skipped ${res.skipped}, invalid ${res.invalid}.`,
				bad: res.imported === 0 && res.updated === 0 && (res.invalid > 0 || res.skipped > 0)
			};
		} catch (err) {
			importMessage = { text: (err as Error).message, bad: true };
		} finally {
			importing = false;
		}
	}

	async function handleFileUpload(e: Event) {
		const target = e.currentTarget as HTMLInputElement;
		const file = target.files?.[0];
		if (!file) return;
		importing = true;
		importMessage = null;
		try {
			const res = await importTwitterAccountsFile(file, importPool);
			accounts = res.accounts;
			importMessage = {
				text: `Imported ${res.imported}, updated ${res.updated}, skipped ${res.skipped}, invalid ${res.invalid} from ${file.name}.`,
				bad: res.imported === 0 && res.updated === 0 && (res.invalid > 0 || res.skipped > 0)
			};
		} catch (err) {
			importMessage = { text: (err as Error).message, bad: true };
		} finally {
			importing = false;
			if (fileInput) fileInput.value = '';
		}
	}

	async function toggleEnabled(acc: TwitterAccountSummary) {
		const updated = await updateTwitterAccount(acc.id, { enabled: !acc.enabled });
		accounts = accounts.map((a) => (a.id === acc.id ? updated : a));
	}

	async function changePool(acc: TwitterAccountSummary, pool: TwitterAccountPoolKind) {
		const updated = await updateTwitterAccount(acc.id, { pool });
		accounts = accounts.map((a) => (a.id === acc.id ? updated : a));
	}

	async function handleReset(acc: TwitterAccountSummary) {
		const updated = await resetTwitterAccount(acc.id);
		accounts = accounts.map((a) => (a.id === acc.id ? updated : a));
	}

	async function handleDelete(acc: TwitterAccountSummary) {
		if (!confirm(`Remove X account @${acc.username}?`)) return;
		await deleteTwitterAccount(acc.id);
		accounts = accounts.filter((a) => a.id !== acc.id);
	}

	function formatReset(ts: number): string {
		const diff = ts - Math.floor(Date.now() / 1000);
		if (diff <= 0) return 'ready';
		if (diff < 60) return `${diff}s`;
		return `${Math.ceil(diff / 60)}m`;
	}

	function shortOp(op: string): string {
		if (op === 'SearchTimeline') return 'Search';
		if (op === 'UserTweets') return 'Tweets';
		if (op === 'UserTweetsAndReplies') return 'Replies';
		if (op === 'UserByScreenName') return 'Lookup';
		if (op === 'ListLatestTweetsTimeline') return 'Lists';
		if (op === 'TweetDetail') return 'Detail';
		return op;
	}

	function rlLow(rl: TwitterRateLimitInfo): boolean {
		return rl.restUntil > Math.floor(Date.now() / 1000) || (rl.resetAt > 0 && rl.remaining <= twitterRateLimitReserve);
	}
</script>

<div class="panel" id="twitter">
	<div class="head">
		<span class="panel-title">X / Twitter (twscrape)</span>
		<SaveStatus status={saveStatus} />
	</div>
	<p class="hint">
		Direct X/Twitter ingestion using <code>twscrape</code> with your own cookie accounts in rotation (runs alongside
		Nitter without replacing it). Supports user timelines, user timelines + replies, hashtag/search feeds, and lists.
		Per-endpoint X API rate limits are tracked automatically from response headers so accounts rotate before hitting
		their 15-minute window cap.
	</p>

	<p class="sub-label">Media delivery</p>
	<div class="row" style="flex-wrap: wrap;">
		{#each mediaModes as mode}
			<button
				class="pill"
				class:active={twitterMediaMode === mode.value}
				onclick={() => {
					twitterMediaMode = mode.value;
					scheduleSettingsSave();
				}}
			>
				{mode.label}
			</button>
		{/each}
	</div>

	<div class="opt-row">
		<label class="chk">
			<input type="checkbox" bind:checked={twitterUseVxtwitter} onchange={scheduleSettingsSave} />
			<span>Enrich & sanitize tweets via fxtwitter / vxtwitter (uses the Enrichment API URL in X / Nitter above)</span>
		</label>
	</div>

	<div class="opt-row">
		<label class="inline-field">
			<span>Rate-limit safety buffer (calls reserved per 15-min window):</span>
			<input
				type="number"
				min="0"
				max="50"
				bind:value={twitterRateLimitReserve}
				oninput={scheduleSettingsSave}
				style="width: 72px;"
			/>
		</label>
	</div>

	<!-- Import from teapawt sessions.jsonl -->
	<div class="section">
		<div class="head">
			<span class="panel-title">Import accounts (teapawt sessions.jsonl or cookies)</span>
		</div>
		<p class="hint">
			Upload or paste your teapawt <code>sessions.jsonl</code> file (or <code>username:auth_token=...; ct0=...</code> lines).
			Cookies are encrypted at rest with AES-256-GCM and never sent back to the browser.
		</p>
		<div class="row" style="align-items: center; flex-wrap: wrap;">
			<label class="inline-field">
				<span>Pool:</span>
				<select bind:value={importPool}>
					<option value="auto">Auto (from sessions.jsonl)</option>
					<option value="all">All (search + timelines/lists)</option>
					<option value="search">Search / hashtags only</option>
					<option value="view">Timelines &amp; lists only</option>
				</select>
			</label>
			<input
				bind:this={fileInput}
				type="file"
				accept=".jsonl,.json,.txt"
				onchange={handleFileUpload}
				disabled={importing}
			/>
		</div>
		<textarea
			rows="3"
			bind:value={importText}
			placeholder={'Paste sessions.jsonl lines or username:auth_token=...; ct0=...'}
			style="width: 100%; font-family: var(--mono); font-size: 11.5px; margin-bottom: 8px;"
		></textarea>
		<div class="row">
			<button class="primary" onclick={handleImportText} disabled={importing || !importText.trim()}>
				{importing ? 'Importing…' : 'Import pasted sessions'}
			</button>
			{#if importMessage}
				<span class={importMessage.bad ? 'disconnected' : 'connected'} style="align-self: center; font-size: 12px;">
					{importMessage.text}
				</span>
			{/if}
		</div>
	</div>

	<!-- Add single account -->
	<div class="section">
		<div class="head">
			<span class="panel-title">Add single account</span>
		</div>
		<div class="grid-add">
			<input type="text" placeholder="Username (label)" bind:value={newUsername} autocomplete="off" />
			<input type="password" placeholder="auth_token cookie" bind:value={newAuthToken} autocomplete="new-password" />
			<input type="password" placeholder="ct0 cookie" bind:value={newCt0} autocomplete="new-password" />
			<input type="text" placeholder="Optional proxy (http://…)" bind:value={newProxy} autocomplete="off" />
			<select bind:value={newPool}>
				<option value="all">Pool: All</option>
				<option value="search">Pool: Search</option>
				<option value="view">Pool: Timelines/Lists</option>
			</select>
			<button
				class="primary"
				onclick={handleAddAccount}
				disabled={adding || !newUsername.trim() || !newAuthToken.trim() || !newCt0.trim()}
			>
				{adding ? 'Saving…' : 'Add account'}
			</button>
		</div>
		{#if addMessage}
			<p class="status-row {addMessage.bad ? 'disconnected' : 'connected'}" style="margin-top: 6px;">{addMessage.text}</p>
		{/if}
	</div>

	<!-- Account pool list & rate-limit status -->
	<div class="section">
		<div class="head">
			<span class="panel-title">Configured accounts ({accounts.length})</span>
			<button onclick={loadAccounts} disabled={loadingAccounts} style="font-size: 11.5px; padding: 3px 8px;">
				{loadingAccounts ? 'Refreshing…' : 'Refresh'}
			</button>
		</div>
		{#if accountsError}
			<p class="status-row disconnected">{accountsError}</p>
		{:else if loadingAccounts && accounts.length === 0}
			<p class="hint">Loading accounts…</p>
		{:else if accounts.length === 0}
			<p class="hint">No X/Twitter accounts configured yet. Import your teapawt <code>sessions.jsonl</code> or add an account above.</p>
		{:else}
			<div class="acc-list">
				{#each accounts as acc (acc.id)}
					<div class="acc-row" class:disabled={!acc.enabled || acc.status === 'rejected'}>
						<div class="acc-top">
							<b>@{acc.username}</b>
							<span class="badge st-{acc.status}">{acc.status}</span>
							<span class="meta">{acc.totalRequests} reqs</span>
							{#if acc.hasProxy}<span class="badge">proxy</span>{/if}
							<div class="acc-actions">
								<select
									value={acc.pool}
									onchange={(e) => changePool(acc, (e.currentTarget as HTMLSelectElement).value as TwitterAccountPoolKind)}
									aria-label="Account pool"
								>
									<option value="all">All</option>
									<option value="search">Search</option>
									<option value="view">View</option>
								</select>
								<button onclick={() => toggleEnabled(acc)}>{acc.enabled ? 'Disable' : 'Enable'}</button>
								{#if acc.status !== 'active' || acc.lastError || acc.rateLimits.some((r) => r.restUntil > 0)}
									<button onclick={() => handleReset(acc)} title="Clear cooldowns &amp; mark active">Reset</button>
								{/if}
								<button class="danger" onclick={() => handleDelete(acc)}>Remove</button>
							</div>
						</div>
						{#if acc.lastError}
							<div class="acc-err">{acc.lastError}</div>
						{/if}
						{#if acc.rateLimits.length > 0}
							<div class="rl-row">
								{#each acc.rateLimits as rl (rl.operation)}
									<span class="rl-chip" class:low={rlLow(rl)}>
										{shortOp(rl.operation)}: {rl.remaining}/{rl.limit}
										{#if rl.restUntil > Math.floor(Date.now() / 1000)}
											· cool {formatReset(rl.restUntil)}
										{:else if rl.resetAt > 0}
											· {formatReset(rl.resetAt)}
										{/if}
									</span>
								{/each}
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	</div>
</div>

<style>
	.panel {
		background: var(--surface);
		border: 0.5px solid var(--border);
		border-radius: 12px;
		padding: 16px;
		margin-bottom: 14px;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 4px;
	}
	.panel-title {
		font-size: 13px;
		font-weight: 500;
	}
	.sub-label {
		font-size: 12px;
		font-weight: 500;
		margin: 8px 0 6px;
	}
	.hint {
		font-size: 12px;
		color: var(--text-secondary);
		margin: 4px 0 12px;
	}
	.row {
		display: flex;
		gap: 8px;
		margin-bottom: 10px;
	}
	.opt-row {
		margin-bottom: 10px;
		font-size: 12px;
	}
	.chk {
		display: flex;
		align-items: center;
		gap: 8px;
		cursor: pointer;
	}
	.inline-field {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 12px;
	}
	.section {
		margin-top: 14px;
		padding-top: 14px;
		border-top: 0.5px solid var(--border);
	}
	.primary {
		background: var(--pill-bg);
		color: var(--pill-text);
		border-color: var(--pill-bg);
	}
	.pill {
		font-size: 12px;
		padding: 6px 12px;
		border-radius: var(--radius);
		border: 0.5px solid var(--border);
		background: var(--surface-2);
		color: var(--text-secondary);
	}
	.pill.active {
		background: var(--pill-bg);
		color: var(--pill-text);
		border-color: var(--pill-bg);
	}
	.grid-add {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
		gap: 8px;
	}
	.status-row {
		font-size: 12px;
	}
	.connected {
		color: var(--text-success);
	}
	.disconnected {
		color: var(--text-danger);
	}
	.acc-list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 8px;
	}
	.acc-row {
		padding: 10px 12px;
		border: 0.5px solid var(--border);
		border-radius: 8px;
		background: var(--surface-2);
	}
	.acc-row.disabled {
		opacity: 0.65;
	}
	.acc-top {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		font-size: 12.5px;
	}
	.acc-actions {
		margin-left: auto;
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.acc-actions button,
	.acc-actions select {
		font-size: 11.5px;
		padding: 3px 8px;
	}
	.danger {
		color: var(--text-danger);
	}
	.meta {
		font-size: 11.5px;
		color: var(--text-secondary);
		font-family: var(--mono);
	}
	.badge {
		font-size: 10.5px;
		padding: 1px 6px;
		border-radius: 4px;
		border: 0.5px solid var(--border);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	.badge.st-active {
		color: var(--text-success);
		border-color: color-mix(in srgb, var(--text-success) 45%, transparent);
	}
	.badge.st-restricted {
		color: #d99b26;
		border-color: color-mix(in srgb, #d99b26 45%, transparent);
	}
	.badge.st-rejected {
		color: var(--text-danger);
		border-color: color-mix(in srgb, var(--text-danger) 45%, transparent);
	}
	.acc-err {
		margin-top: 6px;
		font-size: 11.5px;
		color: var(--text-danger);
	}
	.rl-row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-top: 8px;
	}
	.rl-chip {
		font-size: 11px;
		font-family: var(--mono);
		padding: 2px 7px;
		border-radius: 4px;
		background: var(--surface);
		border: 0.5px solid var(--border);
		color: var(--text-secondary);
	}
	.rl-chip.low {
		color: var(--text-danger);
		border-color: color-mix(in srgb, var(--text-danger) 45%, transparent);
	}
</style>
