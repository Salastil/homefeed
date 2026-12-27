import { getBackendUrl } from './config';
import { getApiKey, setApiKey, clearApiKey } from './adminAuth';
import type {
	AdminSettings,
	AdminSource,
	AdminTrackedEvent,
	CategoryPriority,
	ModelCatalog,
	SynthesisModelList,
	AiStatus,
	AiStatusBySlot,
	TelegramStatus,
	LogEntry,
	GeocodeResult,
	AdminStockTicker,
	AdminStocksConfig,
	AdminBookmark,
	AdminBookmarksConfig,
	Poe2BrowseEntry,
	AdminPoe2Entry,
	AdminWeatherSettings,
	InstalledWidget,
	WidgetUploadManifest,
	AdminSearchEngine,
	PipelineStats,
	SynthesisRun,
	ModelContextInfo,
	ForceRecapResult
} from './adminTypes';
import type { AiUsageProvider } from './types';

async function request<T>(path: string, options: RequestInit = {}, fetchFn: typeof fetch = fetch): Promise<T> {
	// Fastify's default JSON body parser rejects an empty body when Content-Type is
	// application/json ("Body cannot be empty when content-type is set to
	// 'application/json'") — so this header is only attached when there's actually a
	// body to send (PATCH/POST with a JSON payload), never for bodyless DELETE/POST calls.
	const headers: Record<string, string> = { ...(options.headers as Record<string, string> | undefined) };
	if (options.body) headers['Content-Type'] = 'application/json';
	const apiKey = getApiKey();
	if (apiKey) headers['X-Api-Key'] = apiKey;

	const res = await fetchFn(`${getBackendUrl()}${path}`, {
		...options,
		headers
	});
	if (res.status === 401) {
		const err = new Error('unauthorized') as Error & { status?: number };
		err.status = 401;
		throw err;
	}
	if (!res.ok) throw new Error(`Admin request failed: ${path} (${res.status})`);
	if (res.status === 204) return undefined as T;
	return res.json();
}

// Auth — there's no backend session to create; "logging in" means storing the
// entered key locally and confirming it actually works with one real authenticated
// call (getSettings has no side effects), and "logging out" is just discarding it.
export async function login(apiKey: string, fetchFn: typeof fetch = fetch): Promise<void> {
	setApiKey(apiKey);
	try {
		await getSettings(fetchFn);
	} catch (err) {
		clearApiKey();
		if ((err as { status?: number }).status === 401) throw new Error('Invalid API key');
		throw err;
	}
}

export async function logout(): Promise<void> {
	clearApiKey();
}

// Settings
export const getSettings = (fetchFn?: typeof fetch) =>
	request<AdminSettings>('/api/admin/settings', {}, fetchFn);

export interface StorylineStatus {
	reachable: boolean | null;
	lastTickAt: string | null;
	recentPending: number;
	backfillPending: number;
	backfillOldest: string | null;
	backfillDone: number;
	backfillRatePerMin: number | null;
	backfillEtaMinutes: number | null;
	storylines: number;
	developments: number;
}

/** Names a storyline by hand; an empty name hands it back to the engine. */
export const renameStoryline = (id: string, tag: string) =>
	request<{ tag: string; tagLocked: boolean }>(`/api/admin/storylines/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ tag }) });
/** The storylines each filter has caught in the last 24 hours, in filter order. */
export interface StorylineFilterMatches {
	name: string;
	storylines: { id: string; tag: string; label: string; itemCount: number }[];
}
export const getStorylineFilterMatches = () => request<StorylineFilterMatches[]>('/api/admin/storylines/filter-matches');
export const getStorylineStatus = (fetchFn?: typeof fetch) => request<StorylineStatus>('/api/admin/storylines/status', {}, fetchFn);

/** `storylines` may be partial too: the backend keeps the fields that aren't sent. */
export const updateSettings = (patch: Partial<Omit<AdminSettings, 'storylines'>> & { storylines?: Partial<AdminSettings['storylines']> }, fetchFn?: typeof fetch) =>
	request<AdminSettings>('/api/admin/settings', { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

// Categories
export const createCategory = (
	name: string,
	isPrivate = false,
	isSpillover = false,
	disableAi = false,
	fetchFn?: typeof fetch
) =>
	request<CategoryPriority>(
		'/api/admin/categories',
		{ method: 'POST', body: JSON.stringify({ name, isPrivate, isSpillover, disableAi }) },
		fetchFn
	);

export interface BoardSlotCfg {
	columns: string[];
	rotateSeconds: number;
}
export interface BoardLayoutCfg {
	slots: BoardSlotCfg[];
	hidden: string[];
	colors: Record<string, string>;
	autoRotateQuiet: boolean;
	autoFold: boolean;
}
export interface BoardColumnInfo {
	key: string;
	kind: 'category' | 'wire' | 'general';
	id: string | null;
	name: string;
	isPrivate: boolean;
	disableAi: boolean;
	sources: string[];
}
export interface BoardOverview {
	layout: BoardLayoutCfg;
	saved: boolean;
	columns: BoardColumnInfo[];
	sources: { id: string; name: string; type: string; category: string[]; enabled: boolean }[];
}

export const getBoardOverview = (fetchFn?: typeof fetch) => request<BoardOverview>('/api/admin/board', {}, fetchFn);

export const updateCategory = (id: string, patch: { name?: string; isPrivate?: boolean; disableAi?: boolean }, fetchFn?: typeof fetch) =>
	request<BoardOverview>(`/api/admin/categories/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

/** A column's "AI rewrite" switch: categories keep it on the category, Wire and General in the settings. */
export async function setColumnAi(col: BoardColumnInfo, on: boolean, fetchFn?: typeof fetch): Promise<BoardOverview> {
	if (col.kind === 'category' && col.id) return updateCategory(col.id, { disableAi: !on }, fetchFn);
	if (col.kind === 'general') await updateSettings({ generalAiRewrite: on }, fetchFn);
	if (col.kind === 'wire') await updateSettings({ wireAiRewrite: on }, fetchFn);
	return getBoardOverview(fetchFn);
}

export const deleteCategory = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/categories/${id}`, { method: 'DELETE' }, fetchFn);

// Sources
export const getSources = (fetchFn?: typeof fetch) =>
	request<AdminSource[]>('/api/admin/sources', {}, fetchFn);

export const addSource = (source: Partial<AdminSource>, fetchFn?: typeof fetch) =>
	request<AdminSource>('/api/admin/sources', { method: 'POST', body: JSON.stringify(source) }, fetchFn);

export const updateSource = (id: string, patch: Partial<AdminSource>, fetchFn?: typeof fetch) =>
	request<AdminSource>(`/api/admin/sources/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const deleteSource = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/sources/${id}`, { method: 'DELETE' }, fetchFn);

/** What "Add by URL" found for a pasted link or handle (backend api/sourceDetect.ts). */
export interface DetectedSource {
	type: AdminSource['type'];
	name: string;
	url: string;
	found: string;
	existing: { id: string; name: string; category: string[] } | null;
	note: string | null;
}

/** Throws an Error carrying the backend's own explanation when nothing usable was found. */
export async function detectSource(input: string): Promise<DetectedSource> {
	const apiKey = getApiKey();
	const res = await fetch(`${getBackendUrl()}/api/admin/sources/detect`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'X-Api-Key': apiKey } : {}) },
		body: JSON.stringify({ input })
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error ?? `Couldn't read that link (${res.status})`);
	return body as DetectedSource;
}

export const pollSourceNow = (id: string, fetchFn?: typeof fetch) =>
	request<{ ingested: number; source: AdminSource }>(`/api/admin/sources/${id}/poll`, { method: 'POST' }, fetchFn);

// Deletes this source's published articles and requeues their raw items for republish —
// picks up pipeline changes without needing the feed to resurface the same items.
export const reissueSourceContent = (id: string, fetchFn?: typeof fetch) =>
	request<{ articlesDeleted: number; itemsRequeued: number }>(`/api/admin/sources/${id}/reissue`, { method: 'POST' }, fetchFn);

// Fixes one specific bad article regardless of how many sources it merged — unlike
// reissueSourceContent above, which deliberately won't touch a multi-source article.
export const reissueArticle = (id: string, fetchFn?: typeof fetch) =>
	request<{ articlesDeleted: number; itemsRequeued: number }>(`/api/admin/articles/${id}/reissue`, { method: 'POST' }, fetchFn);

// Content clearing — wipe articles/media/a source's raw items so they can be repopulated fresh.
export const clearSourceContent = (id: string, fetchFn?: typeof fetch) =>
	request<{ itemsDeleted: number; articlesDeleted: number }>(`/api/admin/content/sources/${id}`, { method: 'DELETE' }, fetchFn);

export const clearAllArticles = (fetchFn?: typeof fetch) =>
	request<{ deleted: number }>('/api/admin/content/articles', { method: 'DELETE' }, fetchFn);

export const clearAllMedia = (fetchFn?: typeof fetch) =>
	request<{ deleted: number }>('/api/admin/content/media', { method: 'DELETE' }, fetchFn);

// Tracked events
export const getEvents = (fetchFn?: typeof fetch) =>
	request<AdminTrackedEvent[]>('/api/admin/events', {}, fetchFn);

export const addEvent = (event: Partial<AdminTrackedEvent>, fetchFn?: typeof fetch) =>
	request<AdminTrackedEvent>('/api/admin/events', { method: 'POST', body: JSON.stringify(event) }, fetchFn);

export const updateEvent = (id: string, patch: Partial<AdminTrackedEvent>, fetchFn?: typeof fetch) =>
	request<AdminTrackedEvent>(`/api/admin/events/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const deleteEvent = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/events/${id}`, { method: 'DELETE' }, fetchFn);

// Runs this item's recap immediately, ignoring its recapIntervalHours cadence — still
// summarizes the same real window (everything since lastRecapAt) and still requires
// there to actually be something new to summarize (see the backend route).
export const forceRecap = (id: string, fetchFn?: typeof fetch) =>
	request<ForceRecapResult>(`/api/admin/events/${id}/recap-now`, { method: 'POST' }, fetchFn);

// Models / AI service
export const getModels = (fetchFn?: typeof fetch) =>
	request<ModelCatalog>('/api/admin/models', {}, fetchFn);

/** What the writer's server has installed; with host/port, asks that server instead of the saved one. */
export const getSynthesisModels = (target?: { host: string; port: number | string }, fetchFn?: typeof fetch) =>
	request<SynthesisModelList>(
		`/api/admin/models/synthesis${target ? `?host=${encodeURIComponent(target.host)}&port=${encodeURIComponent(target.port)}` : ''}`,
		{},
		fetchFn
	);

export const getAiStatus = (fetchFn?: typeof fetch) =>
	request<AiStatusBySlot>('/api/admin/ai-status', {}, fetchFn);

// Tests whatever host/port is currently on screen, independent of what's saved —
// see the backend route's comment for why this is a separate endpoint from getAiStatus.
export const testAiConnection = (host: string, port: number, fetchFn?: typeof fetch) =>
	request<AiStatus>(`/api/admin/ai-status/test?host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`, {}, fetchFn);

export const getModelContext = (model: string, fetchFn?: typeof fetch) =>
	request<ModelContextInfo>(`/api/admin/model-context?model=${encodeURIComponent(model)}`, {}, fetchFn);

// Telegram account (Connections tab) — API ID/hash and the resulting login session are
// stored encrypted at rest server-side (see backend telegram/credentials.ts); none of
// these ever come back from the server, only status flags.
export const getTelegramStatus = (fetchFn?: typeof fetch) =>
	request<TelegramStatus>('/api/admin/telegram/status', {}, fetchFn);

export const saveTelegramCredentials = (apiId: number, apiHash: string, fetchFn?: typeof fetch) =>
	request<{ credentialsConfigured: boolean }>(
		'/api/admin/telegram/credentials',
		{ method: 'POST', body: JSON.stringify({ apiId, apiHash }) },
		fetchFn
	);

export const startTelegramLogin = (phoneNumber: string, fetchFn?: typeof fetch) =>
	request<{ phase: 'code-sent' }>(
		'/api/admin/telegram/login/start',
		{ method: 'POST', body: JSON.stringify({ phoneNumber }) },
		fetchFn
	);

export const verifyTelegramCode = (code: string, fetchFn?: typeof fetch) =>
	request<{ phase: 'connected' | 'password-needed'; connected?: boolean; phone?: string | null }>(
		'/api/admin/telegram/login/verify',
		{ method: 'POST', body: JSON.stringify({ code }) },
		fetchFn
	);

export const verifyTelegramPassword = (password: string, fetchFn?: typeof fetch) =>
	request<{ phase: 'connected'; connected?: boolean; phone?: string | null }>(
		'/api/admin/telegram/login/verify',
		{ method: 'POST', body: JSON.stringify({ password }) },
		fetchFn
	);

export const telegramLogout = (fetchFn?: typeof fetch) =>
	request<TelegramStatus>('/api/admin/telegram/logout', { method: 'POST' }, fetchFn);

// X / Twitter (twscrape) accounts — credentials are stored encrypted server-side and never returned.
export const getTwitterAccounts = (fetchFn?: typeof fetch) =>
	request<import('./adminTypes').TwitterAccountsResponse>('/api/admin/twitter/accounts', {}, fetchFn);

export const addTwitterAccount = (
	body: {
		username: string;
		authToken: string;
		ct0: string;
		proxy?: string | null;
		pool?: 'all' | 'search' | 'view';
		enabled?: boolean;
	},
	fetchFn?: typeof fetch
) => request<import('./adminTypes').TwitterAccountSummary>('/api/admin/twitter/accounts', { method: 'POST', body: JSON.stringify(body) }, fetchFn);

export const updateTwitterAccount = (
	id: string,
	patch: {
		pool?: 'all' | 'search' | 'view';
		enabled?: boolean;
		status?: 'active' | 'restricted' | 'rejected' | 'disabled';
		authToken?: string;
		ct0?: string;
		proxy?: string | null;
	},
	fetchFn?: typeof fetch
) => request<import('./adminTypes').TwitterAccountSummary>(`/api/admin/twitter/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const resetTwitterAccount = (id: string, fetchFn?: typeof fetch) =>
	request<import('./adminTypes').TwitterAccountSummary>(`/api/admin/twitter/accounts/${id}/reset`, { method: 'POST' }, fetchFn);

export const deleteTwitterAccount = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/twitter/accounts/${id}`, { method: 'DELETE' }, fetchFn);

export const importTwitterAccountsText = (text: string, pool: 'auto' | 'all' | 'search' | 'view' = 'auto', fetchFn?: typeof fetch) =>
	request<import('./adminTypes').TwitterImportResult>(
		'/api/admin/twitter/accounts/import',
		{ method: 'POST', body: JSON.stringify({ text, pool }) },
		fetchFn
	);

export async function importTwitterAccountsFile(file: File, pool: 'auto' | 'all' | 'search' | 'view' = 'auto'): Promise<import('./adminTypes').TwitterImportResult> {
	const apiKey = getApiKey();
	const form = new FormData();
	form.append('file', file);
	const res = await fetch(`${getBackendUrl()}/api/admin/twitter/accounts/import?pool=${encodeURIComponent(pool)}`, {
		method: 'POST',
		headers: apiKey ? { 'X-Api-Key': apiKey } : {},
		body: form
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error ?? `Import failed (${res.status})`);
	return body as import('./adminTypes').TwitterImportResult;
}

// Logs
export const getLogs = (filters: { level?: 'info' | 'warn' | 'error'; limit?: number } = {}, fetchFn?: typeof fetch) => {
	const qs = new URLSearchParams(filters as Record<string, string>).toString();
	return request<LogEntry[]>(`/api/admin/logs${qs ? `?${qs}` : ''}`, {}, fetchFn);
};

export const getPipelineStats = (fetchFn?: typeof fetch) => request<PipelineStats>('/api/admin/pipeline-stats', {}, fetchFn);

/** Aborts whatever generate() call Ollama is currently running (see backend's inference/stats.ts) — 404 if nothing was in flight (it may have just finished on its own). */
export const cancelSynthesis = (fetchFn?: typeof fetch) => request<{ ok: true }>('/api/admin/synthesis/cancel', { method: 'POST' }, fetchFn);

export const getSynthesisRuns = (filters: { limit?: number } = {}, fetchFn?: typeof fetch) => {
	const qs = new URLSearchParams(filters as Record<string, string>).toString();
	return request<SynthesisRun[]>(`/api/admin/synthesis-runs${qs ? `?${qs}` : ''}`, {}, fetchFn);
};

// Weather — config/cache now live behind the widget's own dedicated admin route (see
// backend/src/widgets/weather/plugin.ts) rather than riding along on AdminSettings.
export const getWeatherConfig = (fetchFn?: typeof fetch) =>
	request<AdminWeatherSettings>('/api/admin/widget/weather', {}, fetchFn);

export const updateWeatherConfig = (patch: Partial<AdminWeatherSettings>, fetchFn?: typeof fetch) =>
	request<AdminWeatherSettings>('/api/admin/widget/weather', { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const geocodeLocation = (query: string, fetchFn?: typeof fetch) =>
	request<GeocodeResult[]>(`/api/admin/widget/weather/geocode?query=${encodeURIComponent(query)}`, {}, fetchFn);

// Stocks
export const getStockTickers = (fetchFn?: typeof fetch) =>
	request<AdminStockTicker[]>('/api/admin/widget/stocks', {}, fetchFn);

export const addStockTicker = (label: string, symbol: string, fetchFn?: typeof fetch) =>
	request<AdminStockTicker>('/api/admin/widget/stocks', { method: 'POST', body: JSON.stringify({ label, symbol }) }, fetchFn);

export const updateStockTicker = (id: string, patch: { label?: string; symbol?: string }, fetchFn?: typeof fetch) =>
	request<AdminStockTicker>(`/api/admin/widget/stocks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const getStocksConfig = (fetchFn?: typeof fetch) =>
	request<AdminStocksConfig>('/api/admin/widget/stocks/config', {}, fetchFn);

export const updateStocksConfig = (pollIntervalMinutes: number, fetchFn?: typeof fetch) =>
	request<AdminStocksConfig>(
		'/api/admin/widget/stocks/config',
		{ method: 'PATCH', body: JSON.stringify({ pollIntervalMinutes }) },
		fetchFn
	);

export const deleteStockTicker = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widget/stocks/${id}`, { method: 'DELETE' }, fetchFn);

// Bookmarks
export const getAdminBookmarks = (fetchFn?: typeof fetch) =>
	request<AdminBookmark[]>('/api/admin/widget/bookmarks', {}, fetchFn);

export const addBookmark = (name: string, url: string, isPrivate = false, fetchFn?: typeof fetch) =>
	request<AdminBookmark>(
		'/api/admin/widget/bookmarks',
		{ method: 'POST', body: JSON.stringify({ name, url, isPrivate }) },
		fetchFn
	);

export const updateBookmark = (id: string, patch: { name?: string; url?: string; isPrivate?: boolean }, fetchFn?: typeof fetch) =>
	request<AdminBookmark>(`/api/admin/widget/bookmarks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }, fetchFn);

export const deleteBookmark = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widget/bookmarks/${id}`, { method: 'DELETE' }, fetchFn);

export const getBookmarksConfig = (fetchFn?: typeof fetch) =>
	request<AdminBookmarksConfig>('/api/admin/widget/bookmarks/config', {}, fetchFn);

export const updateBookmarksConfig = (columns: 1 | 2 | 3, fetchFn?: typeof fetch) =>
	request<AdminBookmarksConfig>(
		'/api/admin/widget/bookmarks/config',
		{ method: 'PATCH', body: JSON.stringify({ columns }) },
		fetchFn
	);

// PoE2 — league is always auto-detected, never admin-set (see widgets/poe2/poll.ts).
export const browsePoe2Currencies = (fetchFn?: typeof fetch) =>
	request<Poe2BrowseEntry[]>('/api/admin/widget/poe2/browse', {}, fetchFn);

export const getPoe2Watchlist = (fetchFn?: typeof fetch) =>
	request<AdminPoe2Entry[]>('/api/admin/widget/poe2/watchlist', {}, fetchFn);

export const addPoe2WatchlistEntry = (
	base: { currencyId: string; name: string },
	quote: { currencyId: string; name: string },
	fetchFn?: typeof fetch
) =>
	request<AdminPoe2Entry>(
		'/api/admin/widget/poe2/watchlist',
		{ method: 'POST', body: JSON.stringify({ base, quote }) },
		fetchFn
	);

export const removePoe2WatchlistEntry = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widget/poe2/watchlist/${id}`, { method: 'DELETE' }, fetchFn);

// Search widget — custom search engines, admin-managed (see widgets/searchbar/index.mjs).
// Not part of the core app; only reachable once the "searchbar" pluggable widget is
// installed, same as poe2's routes above are only meaningful with poe2 present.
export const getSearchEngines = (fetchFn?: typeof fetch) =>
	request<AdminSearchEngine[]>('/api/admin/widget/searchbar/engines', {}, fetchFn);

export const addSearchEngine = (name: string, urlTemplate: string, fetchFn?: typeof fetch) =>
	request<AdminSearchEngine>(
		'/api/admin/widget/searchbar/engines',
		{ method: 'POST', body: JSON.stringify({ name, urlTemplate }) },
		fetchFn
	);

export const removeSearchEngine = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widget/searchbar/engines/${id}`, { method: 'DELETE' }, fetchFn);

// AI Usage (built in): the reporter's ingest token, and the last report from each provider.
export const getAiUsageAdmin = (fetchFn?: typeof fetch) =>
	request<{ token: string; providers: AiUsageProvider[] }>('/api/admin/widget/aiusage', {}, fetchFn);

export const rotateAiUsageToken = (fetchFn?: typeof fetch) =>
	request<{ token: string }>('/api/admin/widget/aiusage/token', { method: 'POST' }, fetchFn);

export const forgetAiUsageProvider = (provider: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widget/aiusage/${provider}`, { method: 'DELETE' }, fetchFn);

// Pluggable widgets (upload/list/enable/delete) — see backend/src/widgets/install.ts,
// uninstall.ts. Built-in widgets (source: 'builtin') 400 on deleteWidget.
export const listWidgets = (fetchFn?: typeof fetch) =>
	request<InstalledWidget[]>('/api/admin/widgets', {}, fetchFn);

export const installWidget = (manifest: WidgetUploadManifest, files: Record<string, string>, fetchFn?: typeof fetch) =>
	request<{ id: string }>('/api/admin/widgets', { method: 'POST', body: JSON.stringify({ manifest, files }) }, fetchFn);

export const setWidgetEnabled = (id: string, enabled: boolean, fetchFn?: typeof fetch) =>
	request<InstalledWidget>(`/api/admin/widgets/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }, fetchFn);

export const setWidgetPrivate = (id: string, isPrivate: boolean, fetchFn?: typeof fetch) =>
	request<InstalledWidget>(`/api/admin/widgets/${id}`, { method: 'PATCH', body: JSON.stringify({ isPrivate }) }, fetchFn);

export const deleteWidget = (id: string, fetchFn?: typeof fetch) =>
	request<void>(`/api/admin/widgets/${id}`, { method: 'DELETE' }, fetchFn);

// Config export/import (see backend/src/storage/backup.ts for what's included/excluded) —
// bespoke fetch calls rather than request<T>(), since these bodies are binary/multipart,
// not JSON. Both still need the X-Api-Key header attached manually: a plain <a href>
// download wouldn't carry it (it's a custom header, not a cookie), and FormData needs no
// Content-Type override (the browser sets its own multipart boundary automatically).
export async function exportBackup(fetchFn: typeof fetch = fetch): Promise<Blob> {
	const apiKey = getApiKey();
	const headers: Record<string, string> = {};
	if (apiKey) headers['X-Api-Key'] = apiKey;
	const res = await fetchFn(`${getBackendUrl()}/api/admin/backup/export`, { headers });
	if (!res.ok) throw new Error(`Export failed (${res.status})`);
	return res.blob();
}

export async function importBackup(file: File, fetchFn: typeof fetch = fetch): Promise<{ ok: true; warnings: string[] }> {
	const apiKey = getApiKey();
	const headers: Record<string, string> = {};
	if (apiKey) headers['X-Api-Key'] = apiKey;
	const body = new FormData();
	body.append('file', file);
	const res = await fetchFn(`${getBackendUrl()}/api/admin/backup/import`, { method: 'POST', headers, body });
	const data = await res.json();
	if (!res.ok) throw new Error(data.error || `Import failed (${res.status})`);
	return data;
}
