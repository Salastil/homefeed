export interface RetentionSettings {
	publishedArticleMaxAgeDays: number | null;
	rawItemMaxAgeDays: number | null;
	storageCapEnabled: boolean;
	storageCapValue: number;
	storageCapUnit: 'MB' | 'GB';
	storageUsedMB: number;
}

export interface CategoryPriority {
	id: string;
	name: string;
	priorityRank: number;
	isDefault: boolean;
	isPrivate: boolean;
	isSpillover: boolean;
	disableAi: boolean;
}

export interface WeatherHourEntry {
	time: string;
	temp: number;
	conditionText: string;
	icon: string;
}

export interface WeatherDayEntry {
	date: string;
	tempMax: number;
	/** The calendar day's minimum - the fallback for nightLow. */
	tempMin: number;
	/** Short daytime description composed from the hourly forecast, e.g. "Mostly cloudy with a shower". */
	conditionText: string;
	icon: string;
	/** Short description of the night that follows this day, e.g. "A couple of evening showers". */
	nightDescription: string;
	nightIcon: string;
	/** That night's low - what AccuWeather shows as the day's "low". Null when too little of the night is in the forecast. */
	nightLow: number | null;
	/** Percent, 0-100: the day's highest hourly chance of precipitation. */
	precipitationChance: number | null;
	/** Same, for that night alone — what a "Tonight" row shows. */
	nightPrecipitationChance: number | null;
}

export interface WeatherCurrentConditions {
	temp: number;
	feelsLike: number;
	conditionText: string;
	icon: string;
	humidity: number;
	precipitationChance: number;
	windSpeed: number;
	windDirection: string;
	pressure: number;
	sunrise: string;
	sunset: string;
}

export interface WeatherAlert {
	id: string;
	event: string;
	headline: string;
	severity: string;
	expires: string;
}

export interface AdminWeatherSettings {
	locationName: string | null;
	latitude: number | null;
	longitude: number | null;
	unit: 'celsius' | 'fahrenheit';
	windUnit: 'mph' | 'kph';
	pressureUnit: 'inHg' | 'hPa';
	precipUnit: 'in' | 'mm';
	current: WeatherCurrentConditions | null;
	hourly: WeatherHourEntry[];
	daily: WeatherDayEntry[];
	alerts: WeatherAlert[];
	summary: string | null;
	updatedAt: string | null;
}

export interface GeocodeResult {
	name: string;
	admin1: string | null;
	country: string | null;
	latitude: number;
	longitude: number;
}

export interface AdminStockTicker {
	id: string;
	label: string;
	symbol: string;
	priorityRank: number;
	lastPrice: number | null;
	lastChangePercent: number | null;
	lastPolledAt: string | null;
	lastError: string | null;
}

export interface AdminBookmark {
	id: string;
	name: string;
	url: string;
	priorityRank: number;
	isPrivate: boolean;
}

/** Response from GET/PATCH /api/admin/widget/bookmarks/config — how many columns the sidebar/widget layout uses. */
export interface AdminBookmarksConfig {
	columns: 1 | 2 | 3;
}

export interface Poe2BrowseEntry {
	id: string;
	name: string;
}

export interface AdminPoe2Entry {
	id: string;
	baseCurrencyId: string;
	baseName: string;
	quoteCurrencyId: string;
	quoteName: string;
	priorityRank: number;
	lastRate: number | null;
	lastChange24h: number | null;
	lastPolledAt: string | null;
	lastError: string | null;
}

/** Stocks widget config — how often Yahoo is polled. See backend/src/widgets/stocks/db.ts for why the options stop at 1 minute. */
export interface AdminStocksConfig {
	pollIntervalMinutes: number;
}

export interface AdminWidgetsEnabled {
	weather: boolean;
	stocks: boolean;
	bookmarks: boolean;
	poe2: boolean;
}

/** A row from the installed_widgets registry — see backend/src/storage/db/installedWidgets.ts. */
export interface InstalledWidget {
	id: string;
	displayName: string;
	source: 'builtin' | 'uploaded';
	enabled: boolean;
	/** Shown only to visitors who have unlocked private access. */
	isPrivate: boolean;
	priorityRank: number;
	version: string;
	frontendEntry: string | null;
	installedAt: string;
}

/** Body for POST /api/admin/widgets — see backend/src/widgets/manifest.ts. */
export interface WidgetUploadManifest {
	id: string;
	displayName: string;
	version: string;
	entry: string;
	frontendEntry?: string;
}

/** A custom search engine for the built-in Search widget — see backend/src/widgets/searchbar/plugin.ts. */
export interface AdminSearchEngine {
	id: string;
	name: string;
	urlTemplate: string;
	priorityRank: number;
	createdAt: string;
}

export interface AdminSettings {
	/** Master switch for the generative AI writer: off, every item publishes as its own article and no recaps are written. */
	aiWriterEnabled: boolean;
	/** "AI rewrite" for the built-in General column (articles from sources with no column). */
	generalAiRewrite: boolean;
	/** "AI rewrite" for the built-in Wire column (X and Telegram posts with no column). Off by default. */
	wireAiRewrite: boolean;
	mergeStrictness: 1 | 2 | 3 | 4 | 5;
	holdBeforePublishMinutes: number;
	tagDedupThreshold: number;
	tagExpiryDays: number;
	followUpMinHoursSinceLast: number;
	followUpMinNewSources: number;
	embeddingServiceHost: string;
	embeddingServicePort: number;
	synthesisServiceHost: string;
	synthesisServicePort: number;
	selectedModels: { embedding: string; synthesis: string };
	nitterMediaMode: 'self-host' | 'proxy' | 'direct';
	twitterMediaMode: 'self-host' | 'proxy' | 'direct';
	twitterUseVxtwitter: boolean;
	twitterRateLimitReserve: number;
	fxtwitterBaseUrl: string;
	nitterInstanceUrl: string;
	telegramMediaMode: 'self-host' | 'proxy';
	synthesisStylePreset: 'default' | 'casual' | 'formal';
	synthesisCustomInstructions: string;
	/** Total context window (prompt + response) requested from Ollama for every synthesis/recap/tag-extraction call. */
	synthesisNumCtx: number;
	/** Max tokens the model may generate per call — too low silently truncates output mid-sentence. */
	synthesisNumPredict: number;
	/** Sends think:false to the synthesis model — see ModelsTab's checkbox copy for what this does and why. */
	synthesisDisableThinking: boolean;
	/** Language every synthesized article and event recap is written in — instructed in the prompt and then verified against the response's script (see backend/src/pipeline/synthesis.ts). */
	synthesisLanguage: string;
	widgets: AdminWidgetsEnabled;
	/** Every installed widget's id (built-in or uploaded), admin-sortable via the Widgets tab's up/down arrows. */
	widgetOrder: string[];
	/** How many columns the bookmark list lays out in, both in the sidebar and the admin panel. */
	bookmarksColumns: 1 | 2 | 3;
	retention: RetentionSettings;
	categoryPriority: CategoryPriority[];
	/** The board's storyline panel and the embedding-only grouping behind it - see the Storylines tab. */
	storylines: StorylineSettings;
	/** Widget positions in the widget row; several widgets in one slot rotate on a timer. Empty = the default arrangement. */
	widgetSlots: { widgets: string[]; rotateSeconds: number }[];
	boardLayout: import('./adminApi').BoardLayoutCfg;
}

export interface StorylineSettings {
	rows: 1 | 2 | 3;
	hybrid: boolean;
	hybridSwitchAt: number;
	rotateSeconds: number;
	includeEvents: boolean;
	jumpOnUpdate: boolean;
	pauseOnHover: boolean;
	joinSimilarity: number;
	minItems: number;
	minSources: number;
	seedWindowHours: number;
	nameGuard: boolean;
	coolingHours: number;
	closeHours: number;
	maxLifetimeHours: number;
	eventJoinSimilarity: number;
	eventMaxHours: number;
	eventCloseHours: number;
	filters: StorylineFilter[];
}

/** An unwanted subject: storylines about `name` or any of its `words` aren't shown. */
export interface StorylineFilter {
	name: string;
	words: string[];
	enabled: boolean;
	/** How long it runs each time it's switched on; null = until switched off by hand. */
	runFor: { amount: number; unit: 'hours' | 'days' | 'weeks' | 'months' } | null;
	/** When the timer switches it off. Send null to (re)start the timer: the server sets it. */
	until: string | null;
}

export type TwitterFeedKind = 'user' | 'user_replies' | 'hashtag' | 'list';
export type TwitterAccountPoolKind = 'all' | 'search' | 'view';
export type TwitterAccountStatus = 'active' | 'restricted' | 'rejected' | 'disabled';

export interface TwitterRateLimitInfo {
	operation: string;
	limit: number;
	remaining: number;
	resetAt: number;
	restUntil: number;
	relapses: number;
	updatedAt: string;
}

export interface TwitterAccountSummary {
	id: string;
	username: string;
	externalId: string | null;
	pool: TwitterAccountPoolKind;
	enabled: boolean;
	status: TwitterAccountStatus;
	lastError: string | null;
	lastUsedAt: string | null;
	totalRequests: number;
	hasAuthToken: boolean;
	hasCt0: boolean;
	hasProxy: boolean;
	rateLimits: TwitterRateLimitInfo[];
	createdAt: string;
}

export interface TwitterAccountsResponse {
	accounts: TwitterAccountSummary[];
	defaultLimits: Record<string, number>;
	windowSeconds: number;
}

export interface TwitterImportResult {
	imported: number;
	updated: number;
	skipped: number;
	invalid: number;
	errors: string[];
	accounts: TwitterAccountSummary[];
}

export interface AdminSource {
	id: string;
	name: string;
	type: 'rss' | 'api' | 'telegram' | 'youtube' | 'nitter' | 'twitter';
	category: string[];
	url: string;
	config?: Record<string, unknown>;
	pollIntervalMinutes: number;
	enabled: boolean;
	pushToTopStories: boolean;
	lastPolledAt: string | null;
	lastError: string | null;
}

export interface AdminTrackedEvent {
	id: string;
	name: string;
	description: string;
	sourceIds: string[];
	/** Only items whose title/summary/body contain at least one of these (case-insensitive) qualify for this event — empty means "match everything from sourceIds". */
	keywords: string[];
	/** Hours between AI recaps, or null to turn recaps off entirely for this item. */
	recapIntervalHours: 1 | 3 | 6 | 12 | 24 | null;
	active: boolean;
	isSpillover: boolean;
	retentionOverrideDays: number | null;
	/** This item's own recap tone, independent of the global Merge-tab synthesis style. */
	recapStylePreset: 'default' | 'casual' | 'formal';
	/** Free-text instructions appended to this item's recap prompt specifically. */
	recapCustomInstructions: string;
}

/** Response from POST /api/admin/events/:id/recap-now. */
export interface ForceRecapResult {
	published: boolean;
	/** Set when published is true. */
	title?: string;
	/** Set when published is false — why nothing was generated (no sources assigned, nothing new since last recap). */
	reason?: string;
}

/** One installed model on the AI writer's server, from GET /api/admin/models/synthesis. */
export interface SynthesisModelInfo {
	name: string;
	sizeBytes: number | null;
	parameterSize: string | null;
	quantization: string | null;
	family: string | null;
	modifiedAt: string | null;
	/** An embedding model, which can't write articles. */
	embeddingOnly: boolean;
}
export interface SynthesisModelList {
	connected: boolean;
	host: string;
	port: number;
	models: SynthesisModelInfo[];
	error?: string;
	checkedAt: string;
}

export interface ModelCatalog {
	embedding: string[];
	synthesis: string[];
}

/** Response from GET /api/admin/model-context — the selected model's own reported max context length, or null if Ollama doesn't expose it for this model/version. */
export interface ModelContextInfo {
	contextLength: number | null;
}

export interface AiStatus {
	connected: boolean;
	host: string;
	port: number;
	ramGB: number | null;
	gpu: string | null;
}

export interface AiStatusBySlot {
	embedding: AiStatus;
	synthesis: AiStatus;
}

export interface TelegramStatus {
	credentialsConfigured: boolean;
	/** True only while the link to Telegram is live right now. */
	connected: boolean;
	/** The logged-in account — kept while the link is down so the panel doesn't offer a pointless re-login. */
	phone: string | null;
	state: 'logged-out' | 'connected' | 'reconnecting' | 'unauthorized';
	/** Why the link is down, when it is. */
	error: string | null;
	downSince: string | null;
	lastSuccessAt: string | null;
}

export interface PipelineStats {
	timestamp: string;
	ollama: {
		inFlight: { label: string; elapsedMs: number } | null;
		sampleCount: number;
		avgGenTokensPerSec: number | null;
		avgPromptTokensPerSec: number | null;
		avgGenerateDurationMs: number | null;
	};
	backlog: {
		totalUnclusteredItems: number;
		directEligibleItems: number;
		awaitingEmbeddingItems: number;
		clusters: {
			total: number;
			readyNow: number;
			readyNowNeedingSynthesis: number;
			onHold: number;
			itemsOnHold: number;
			earliestHoldRemainingMs: number | null;
		};
	};
	estimatedMinutesToClear: number | null;
	lastDirectCycle: { at: string; published: number } | null;
	lastSynthesisCycle: { at: string; published: number } | null;
}

export interface LogEntry {
	id: number;
	timestamp: string;
	level: 'info' | 'warn' | 'error';
	source: string;
	message: string;
	/** The feed (source name, or tracked item) the line is about, if any. */
	feed: string | null;
	/** That source's id, for linking to it. */
	sourceId: string | null;
	/** The article the line is about, for linking to it. */
	articleId: string | null;
}

/** One completed synthesis (merge or event recap) call — persisted benchmark history, not a rolling sample (see backend's storage/db/synthesisRuns.ts). */
export interface SynthesisRun {
	id: number;
	timestamp: string;
	kind: 'merge' | 'recap';
	articleId: string | null;
	articleTitle: string;
	sourceCount: number;
	model: string;
	numCtx: number;
	numPredict: number;
	promptTokens: number | null;
	promptTokensPerSec: number | null;
	genTokens: number | null;
	genTokensPerSec: number | null;
	totalDurationMs: number;
}
