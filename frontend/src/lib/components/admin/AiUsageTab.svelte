<script lang="ts">
	import { onMount } from 'svelte';
	import type { AiUsageProvider } from '$lib/types';
	import { getAiUsageAdmin, rotateAiUsageToken, forgetAiUsageProvider } from '$lib/adminApi';
	import { getBackendUrl } from '$lib/config';
	import { timeAgo } from '$lib/format';

	// Self-fetching, like SearchEnginesTab: it only loads once someone opens the section.
	let token = $state('');
	let providers = $state<AiUsageProvider[]>([]);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let shown = $state(false);
	let copied = $state(false);

	onMount(async () => {
		try {
			({ token, providers } = await getAiUsageAdmin());
		} catch (err) {
			error = (err as Error).message;
		} finally {
			loading = false;
		}
	});

	async function rotate() {
		if (!confirm('Make a new token? The reporter stops working until it is given the new one.')) return;
		token = (await rotateAiUsageToken()).token;
		shown = true;
	}

	async function forget(p: AiUsageProvider) {
		if (!confirm(`Remove ${p.label} from the ticker? It comes back the next time the reporter posts it.`)) return;
		await forgetAiUsageProvider(p.provider);
		providers = providers.filter((x) => x.provider !== p.provider);
	}

	async function copy() {
		await navigator.clipboard.writeText(token);
		copied = true;
		setTimeout(() => (copied = false), 1500);
	}
</script>

<div class="ai-usage">
	<p class="hint">
		Claude's 5-hour and weekly limits and Antigravity's model quotas, in the ticker strip. The numbers need the account's own
		sign-in, so this server doesn't fetch them: <code>tools/ai-usage-reporter</code> runs on the machine where Claude Code
		and Antigravity are signed in and posts them here every few minutes with the token below. A provider whose report is more
		than 20 minutes old is shown faded.
	</p>
	{#if loading}
		<p class="hint">Loading…</p>
	{:else if error}
		<p class="hint" style="color: var(--text-danger);">{error}</p>
	{:else}
		<div class="token">
			<span class="label">Ingest token</span>
			<code class="value">{shown ? token : '•'.repeat(24)}</code>
			<button class="icon-btn" onclick={() => (shown = !shown)}>{shown ? 'Hide' : 'Show'}</button>
			<button class="icon-btn" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
			<button class="icon-btn danger" onclick={rotate}>New token</button>
		</div>
		<p class="hint">
			Endpoints: <code>POST {getBackendUrl()}/api/widget/aiusage/claude</code> and <code>…/antigravity</code>, with
			<code>Authorization: Bearer &lt;token&gt;</code> and the provider's own usage JSON as the body.
		</p>

		{#if providers.length === 0}
			<p class="hint">Nothing reported yet.</p>
		{:else}
			<div class="list">
				{#each providers as p (p.provider)}
					<div class="row">
						<span class="row-name">{p.label}</span>
						<span class="row-detail">{p.windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(' · ')}</span>
						<span class="row-when">{timeAgo(p.reportedAt)}</span>
						<button class="icon-btn danger" onclick={() => forget(p)} title="Remove from the ticker">✕</button>
					</div>
				{/each}
			</div>
		{/if}
	{/if}
</div>

<style>
	.hint {
		font-size: 12px;
		color: var(--text-muted);
		margin: 0 0 10px;
	}
	code {
		font-size: 11.5px;
	}
	.token {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		background: var(--surface-2);
		border-radius: var(--radius);
		padding: 6px 10px;
		margin-bottom: 10px;
	}
	.label {
		font-size: 13px;
	}
	.value {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.list {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--surface-2);
		border-radius: var(--radius);
		padding: 6px 10px;
		font-size: 13px;
	}
	.row-name {
		font-weight: 600;
	}
	.row-detail {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--text-secondary);
	}
	.row-when {
		font-size: 12px;
		color: var(--text-muted);
	}
	.icon-btn {
		font-size: 12px;
		padding: 3px 6px;
		background: transparent;
		border: none;
		color: var(--text-secondary);
		flex-shrink: 0;
	}
	.icon-btn:hover {
		color: var(--text-primary, inherit);
	}
	.icon-btn.danger:hover {
		color: var(--text-danger);
	}
</style>
