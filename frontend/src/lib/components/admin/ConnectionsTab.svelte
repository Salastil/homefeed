<script lang="ts">
	import type { AdminSettings, AiStatusBySlot, TelegramStatus } from '$lib/adminTypes';
	import { getBackendUrl, setBackendUrl } from '$lib/config';
	import {
		updateSettings,
		saveTelegramCredentials,
		startTelegramLogin,
		verifyTelegramCode,
		verifyTelegramPassword,
		telegramLogout,
		getAiStatus,
		testAiConnection
	} from '$lib/adminApi';
	import SaveStatus from './SaveStatus.svelte';
	import TwitterAccountsPanel from './TwitterAccountsPanel.svelte';

	let {
		settings,
		telegramStatus: initialTelegramStatus,
		aiStatus: initialAiStatus
	}: { settings: AdminSettings; telegramStatus: TelegramStatus; aiStatus: AiStatusBySlot } = $props();

	// --- Embedding server (the AI writer's own server is on its page) ---
	// svelte-ignore state_referenced_locally
	let embeddingHost = $state(settings.embeddingServiceHost);
	// svelte-ignore state_referenced_locally
	let embeddingPort = $state(settings.embeddingServicePort);
	// svelte-ignore state_referenced_locally
	let embeddingStatus = $state(initialAiStatus.embedding);
	let embeddingTesting = $state(false);
	let embeddingSave = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	async function saveEmbedding() {
		embeddingSave = 'saving';
		try {
			await updateSettings({ embeddingServiceHost: embeddingHost, embeddingServicePort: embeddingPort });
			embeddingStatus = (await getAiStatus()).embedding;
			embeddingSave = 'saved';
			setTimeout(() => (embeddingSave = 'idle'), 1500);
		} catch {
			embeddingSave = 'error';
		}
	}
	async function testEmbedding() {
		embeddingTesting = true;
		try {
			embeddingStatus = await testAiConnection(embeddingHost, embeddingPort);
		} finally {
			embeddingTesting = false;
		}
	}

	// --- Telegram media (moved here from Retention, next to Nitter's) ---
	// svelte-ignore state_referenced_locally
	let telegramMediaMode = $state(settings.telegramMediaMode);
	let telegramMediaStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	async function saveTelegramMedia(mode: 'self-host' | 'proxy') {
		telegramMediaMode = mode;
		telegramMediaStatus = 'saving';
		try {
			await updateSettings({ telegramMediaMode: mode });
			telegramMediaStatus = 'saved';
			setTimeout(() => (telegramMediaStatus = 'idle'), 1500);
		} catch {
			telegramMediaStatus = 'error';
		}
	}

	let backendUrl = $state(getBackendUrl());
	let backendSaved = $state(false);

	function saveBackendUrl() {
		setBackendUrl(backendUrl);
		backendSaved = true;
		setTimeout(() => (backendSaved = false), 1500);
	}

	// --- Nitter ---
	let nitterInstanceUrl = $state(settings.nitterInstanceUrl);
	let nitterMediaMode = $state(settings.nitterMediaMode);
	let fxtwitterBaseUrl = $state(settings.fxtwitterBaseUrl);
	let nitterStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	let nitterSaveTimer: ReturnType<typeof setTimeout>;

	function scheduleNitterSave() {
		nitterStatus = 'saving';
		clearTimeout(nitterSaveTimer);
		nitterSaveTimer = setTimeout(async () => {
			try {
				await updateSettings({ nitterInstanceUrl, nitterMediaMode, fxtwitterBaseUrl });
				nitterStatus = 'saved';
				setTimeout(() => (nitterStatus = 'idle'), 1500);
			} catch {
				nitterStatus = 'error';
			}
		}, 500);
	}

	const nitterMediaModes: { label: string; value: 'self-host' | 'proxy' | 'direct' }[] = [
		{ label: 'Self-host', value: 'self-host' },
		{ label: 'Proxy (recommended)', value: 'proxy' },
		{ label: 'Direct', value: 'direct' }
	];

	// --- Telegram account ---
	let credentialsConfigured = $state(initialTelegramStatus.credentialsConfigured);
	let apiId = $state('');
	let apiHash = $state('');
	let apiCredsStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');

	type LoginPhase = 'disconnected' | 'phone-entry' | 'code-sent' | 'password-needed' | 'connected' | 'error';
	// A saved session counts as "logged in" even while the link is down (reconnecting) or
	// rejected, so an outage shows the account and its state instead of the login form.
	let loginPhase = $state<LoginPhase>(initialTelegramStatus.phone ? 'connected' : 'disconnected');
	let linkState = $state(initialTelegramStatus.state);
	let linkError = $state(initialTelegramStatus.error);
	let connectedPhone = $state(initialTelegramStatus.phone);
	let phoneNumber = $state('');
	let code = $state('');
	let password = $state('');
	let loginError = $state('');
	let loginBusy = $state(false);

	async function saveApiCredentials() {
		const idNum = Number(apiId);
		if (!idNum || !apiHash.trim()) return;
		apiCredsStatus = 'saving';
		try {
			await saveTelegramCredentials(idNum, apiHash.trim());
			credentialsConfigured = true;
			apiId = '';
			apiHash = '';
			apiCredsStatus = 'saved';
			setTimeout(() => (apiCredsStatus = 'idle'), 1500);
		} catch {
			apiCredsStatus = 'error';
		}
	}

	async function submitPhone() {
		loginBusy = true;
		loginError = '';
		try {
			await startTelegramLogin(phoneNumber.trim());
			loginPhase = 'code-sent';
		} catch (err) {
			loginError = (err as Error).message;
			loginPhase = 'error';
		} finally {
			loginBusy = false;
		}
	}

	async function submitCode() {
		loginBusy = true;
		loginError = '';
		try {
			const result = await verifyTelegramCode(code.trim());
			if (result.phase === 'connected') {
				connectedPhone = result.phone ?? phoneNumber.trim();
				linkState = 'connected';
				linkError = null;
				loginPhase = 'connected';
			} else {
				loginPhase = 'password-needed';
			}
		} catch (err) {
			loginError = (err as Error).message;
			loginPhase = 'error';
		} finally {
			loginBusy = false;
		}
	}

	async function submitPassword() {
		loginBusy = true;
		loginError = '';
		try {
			const result = await verifyTelegramPassword(password);
			connectedPhone = result.phone ?? phoneNumber.trim();
			linkState = 'connected';
			linkError = null;
			loginPhase = 'connected';
		} catch (err) {
			loginError = (err as Error).message;
			loginPhase = 'error';
		} finally {
			loginBusy = false;
		}
	}

	async function disconnectTelegram() {
		if (!confirm('Disconnect this Telegram account? Telegram sources will stop ingesting until you log in again.')) return;
		loginBusy = true;
		try {
			await telegramLogout();
		} finally {
			loginBusy = false;
			loginPhase = 'disconnected';
			linkState = 'logged-out';
			linkError = null;
			connectedPhone = null;
			phoneNumber = '';
			code = '';
			password = '';
		}
	}

	function tryLoginAgain() {
		loginError = '';
		loginPhase = 'disconnected';
		code = '';
		password = '';
	}
</script>

<div class="panel" id="ai-servers">
	<div class="head">
		<span class="panel-title">Embedding server</span>
		<SaveStatus status={embeddingSave} />
	</div>
	<p class="hint">
		The Ollama server that turns articles into embeddings for storylines, tracked-item developments and tags. Cheap enough
		for a CPU. The AI writer's server is set on its own page.
	</p>
	<div class="row">
		<input type="text" bind:value={embeddingHost} placeholder="http://localhost" style="flex: 1" />
		<input type="text" bind:value={embeddingPort} placeholder="11434" style="width: 90px" />
		<button onclick={testEmbedding} disabled={embeddingTesting}>{embeddingTesting ? 'Testing…' : 'Test'}</button>
		<button class="primary" onclick={saveEmbedding}>Save</button>
	</div>
	<div class="status-row">
		{#if embeddingStatus.connected}
			<span class="connected">✓ Connected · {embeddingStatus.host}:{embeddingStatus.port}</span>
		{:else}
			<span class="disconnected">✕ Unreachable</span>
		{/if}
	</div>
</div>

<div class="panel" id="nitter">
	<div class="head">
		<span class="panel-title">X / Nitter</span>
		<SaveStatus status={nitterStatus} />
	</div>
	<p class="hint">
		Which Nitter instance new Nitter sources default to (see the Sources list) — each source's
		own feed URL is what's actually polled and can still be pointed elsewhere individually.
		Public instances are run by volunteers on limited resources; polling one heavily (many
		sources, short intervals) is bad etiquette and risks getting this server rate-limited or
		blocked. For anything beyond light, occasional use, self-host your own instance instead.
	</p>
	<input
		type="text"
		bind:value={nitterInstanceUrl}
		oninput={scheduleNitterSave}
		placeholder="https://nitter.example.com"
		style="width: 100%; margin-bottom: 14px;"
	/>

	<p class="hint" style="margin-top: 0;">
		How images and video attached to ingested tweets are served to visitors. Self-hosting
		downloads and stores everything locally, same as regular article images. Proxying streams
		each request through this server without persisting anything, so only this server's IP is
		ever exposed to Twitter's CDN. Direct hotlinks the original URL straight from Twitter, with
		no server involvement at all.
	</p>
	<div class="row" style="flex-wrap: wrap;">
		{#each nitterMediaModes as mode}
			<button
				class="pill"
				class:active={nitterMediaMode === mode.value}
				onclick={() => {
					nitterMediaMode = mode.value;
					scheduleNitterSave();
				}}
			>
				{mode.label}
			</button>
		{/each}
	</div>

	<p class="hint" style="margin-top: 4px; margin-bottom: 6px;">
		Enrichment API used to fetch full tweet text, author info, and media — any fxtwitter/FixTweet-
		compatible endpoint works. Defaults to the public fxtwitter.com instance; point this at a
		self-hosted FixTweet mirror (or another public instance) instead if you'd rather not depend on it.
	</p>
	<input
		type="text"
		bind:value={fxtwitterBaseUrl}
		oninput={scheduleNitterSave}
		placeholder="https://api.fxtwitter.com"
		style="width: 100%"
	/>
</div>

<TwitterAccountsPanel {settings} />

<div class="panel" id="telegram">
	<div class="head">
		<span class="panel-title">Telegram account</span>
		<SaveStatus status={apiCredsStatus} />
	</div>
	<p class="hint">
		Reading channels requires logging into a real Telegram account (not a bot), so it can see
		any public channel that account can see. Get an API ID/hash from
		<a href="https://my.telegram.org" target="_blank" rel="noreferrer">my.telegram.org</a> — a
		dedicated/secondary account is recommended over your primary one. Both are stored encrypted,
		never sent back to this browser.
	</p>
	<div class="row">
		<input type="text" inputmode="numeric" placeholder="API ID" bind:value={apiId} style="width: 120px" />
		<input type="text" placeholder="API Hash" bind:value={apiHash} style="flex: 1" />
		<button class="primary" onclick={saveApiCredentials} disabled={!apiId || !apiHash.trim()}>Save</button>
	</div>
	{#if credentialsConfigured}
		<div class="status-row"><span class="connected">✓ API credentials saved</span></div>
	{/if}

	<div class="login-section">
		{#if !credentialsConfigured}
			<p class="hint">Save your API ID and hash above before logging in.</p>
		{:else if loginPhase === 'connected'}
			<div class="status-row">
				{#if linkState === 'connected'}
					<span class="connected">✓ Connected as {connectedPhone}</span>
				{:else if linkState === 'unauthorized'}
					<span class="disconnected">✕ {connectedPhone}: {linkError ?? 'Telegram rejected the saved session'}. Disconnect, then log in again.</span>
				{:else}
					<span class="disconnected">⚠ {connectedPhone}: connection to Telegram lost — reconnecting automatically{linkError ? ` (${linkError})` : ''}</span>
				{/if}
			</div>
			<button onclick={disconnectTelegram} disabled={loginBusy}>{loginBusy ? 'Disconnecting…' : 'Disconnect'}</button>
		{:else if loginPhase === 'error'}
			<div class="status-row"><span class="disconnected">✕ {loginError}</span></div>
			<button onclick={tryLoginAgain}>Try again</button>
		{:else if loginPhase === 'code-sent'}
			<p class="hint">Enter the login code Telegram just sent to {phoneNumber}.</p>
			<div class="row">
				<input type="text" placeholder="Login code" bind:value={code} />
				<button class="primary" onclick={submitCode} disabled={loginBusy || !code.trim()}>
					{loginBusy ? 'Verifying…' : 'Verify'}
				</button>
			</div>
		{:else if loginPhase === 'password-needed'}
			<p class="hint">This account has two-factor authentication enabled — enter its password.</p>
			<div class="row">
				<input type="password" placeholder="2FA password" bind:value={password} />
				<button class="primary" onclick={submitPassword} disabled={loginBusy || !password}>
					{loginBusy ? 'Verifying…' : 'Verify'}
				</button>
			</div>
		{:else}
			<div class="row">
				<input type="text" placeholder="Phone number, e.g. +15551234567" bind:value={phoneNumber} />
				<button class="primary" onclick={submitPhone} disabled={loginBusy || !phoneNumber.trim()}>
					{loginBusy ? 'Sending…' : 'Log in'}
				</button>
			</div>
		{/if}
	</div>
</div>

<div class="panel">
	<div class="head">
		<span class="panel-title">Telegram media</span>
		<SaveStatus status={telegramMediaStatus} />
	</div>
	<p class="hint">
		How photos and videos in Telegram posts reach visitors. Telegram media only comes through the logged-in account, so
		there's no Direct option: Self-host downloads and keeps it; Proxy streams each view through this server without keeping
		anything.
	</p>
	<div class="row" style="flex-wrap: wrap;">
		{#each [{ label: 'Self-host', value: 'self-host' as const }, { label: 'Proxy', value: 'proxy' as const }] as mode (mode.value)}
			<button class="pill" class:active={telegramMediaMode === mode.value} onclick={() => saveTelegramMedia(mode.value)}>{mode.label}</button>
		{/each}
	</div>
</div>

<details class="advanced">
	<summary>Advanced: this browser's backend address</summary>
<div class="panel">
	<div class="head">
		<span class="panel-title">Backend address</span>
		{#if backendSaved}<span class="saved-note">✓ Saved to this browser</span>{/if}
	</div>
	<p class="hint">
		Stored in this browser only — each device connecting to the admin panel sets its own
		backend address. Not synced across devices.
	</p>
	<div class="row">
		<input type="text" bind:value={backendUrl} placeholder="https://backend.homefeed.local:8443" />
		<button onclick={saveBackendUrl}>Save</button>
	</div>
</div>
</details>

<style>
	.panel {
		background: var(--surface-1);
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
	.row input {
		flex: 1;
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
	.saved-note {
		font-size: 12px;
		color: var(--text-success);
	}
	.advanced {
		margin-top: 6px;
	}
	.advanced summary {
		cursor: pointer;
		font-size: 12px;
		color: var(--text-secondary);
		margin-bottom: 10px;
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
	.login-section {
		margin-top: 14px;
		padding-top: 14px;
		border-top: 0.5px solid var(--border);
	}
	.login-section .hint {
		margin: 0 0 10px;
	}
</style>
