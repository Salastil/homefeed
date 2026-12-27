export interface Source {
	id: string;
	name: string;
	type: 'rss' | 'api' | 'telegram' | 'youtube' | 'nitter' | 'twitter';
	category: string[];
	url: string | null;
	config: Record<string, unknown>;
	pollIntervalMinutes: number;
	enabled: boolean;
	/** Opt-in — default false, so the homepage ("Top stories") isn't flooded by every ingested source. */
	pushToTopStories: boolean;
	lastPolledAt: string | null;
	lastError: string | null;
	createdAt: string;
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

/** Public/admin view of a stored X/Twitter account — secrets (auth_token, ct0, cookies, proxy) are NEVER included. */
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

/** A single photo/video/gif attached to a tweet, in the tweet's own display order — fxtwitter caps this at 4. */
export interface TweetMediaItem {
	type: 'photo' | 'video' | 'gif';
	url: string;
	/** Video/gif poster frame — null for photos. */
	thumbnailUrl: string | null;
	width: number | null;
	height: number | null;
}

/**
 * The tweet embedded inside a quote-tweet's own <blockquote> — Nitter's RSS carries this
 * fully inline (author, text, one image, permalink), so no extra fxtwitter call is needed
 * to render it. Rendered as a smaller frame nested inside the quoting tweet's card.
 */
export interface QuotedTweet {
	authorName: string;
	authorHandle: string;
	text: string;
	imageUrl: string | null;
	link: string;
}

/** Same shape as TweetMediaItem — distinct name for readability at Telegram call sites. */
export type TelegramMediaItem = TweetMediaItem;

/**
 * A raw reference to a single message's attached media, captured at ingestion time —
 * deliberately NOT a URL, since Telegram has no public hotlinkable media URL the way
 * Twitter does; media bytes only ever come from the authenticated MTProto session.
 * publish.ts resolves this into a real TelegramMediaItem (a servable url) according to
 * the admin's configured telegramMediaMode, at publish time — mirroring how Nitter's
 * tweet media URLs are resolved at publish time too, just starting from a message
 * reference here instead of an already-public CDN URL.
 */
export interface TelegramMediaRef {
	type: 'photo' | 'video' | 'gif';
	/** This media's own message id (a grouped album's items are separate messages, each individually re-fetchable). */
	messageId: string;
	mimeType: string | null;
	width: number | null;
	height: number | null;
}

export interface ContentItem {
	id: string;
	sourceId: string;
	type: 'article' | 'social_post' | 'alert' | 'other';
	title: string;
	summary: string;
	body: string | null;
	images: { url: string; caption?: string; width?: number; height?: number }[];
	videos: { url: string; provider?: string; embedHtml?: string }[];
	link: string;
	publishedAt: string;
	fetchedAt: string;
	tags: string[];
	geo: string | null;
	embedding: number[] | null;
	eventId: string | null;
	clusterId: string | null;
	/** Nitter/Twitter-sourced items only — null for everything else. */
	tweet: {
		id: string;
		authorName: string;
		authorHandle: string;
		avatarUrl: string | null;
		media: TweetMediaItem[];
		/** Set when this item is a bare retweet — the retweeter's handle, e.g. from RSS "RT by @X:". */
		repostedByHandle: string | null;
		/** Set when this item is a quote-tweet — the tweet embedded in its <blockquote>. */
		quotedTweet: QuotedTweet | null;
		/** Set when this item is a reply — the parent tweet it is responding to. */
		repliedToTweet?: QuotedTweet | null;
	} | null;
	/**
	 * Telegram-sourced items only — null for everything else. channelName/channelUsername
	 * describe whoever should be *displayed* as the author — the original channel when
	 * this message is a forward (same as tweet.authorName always being the original
	 * tweet's author, not the retweeter), or the polled channel itself otherwise.
	 * channelUsername is null when a forward's origin has no public handle. Media is
	 * unresolved refs (see TelegramMediaRef); publish.ts resolves them (and the display
	 * avatar) per the admin's configured media mode.
	 */
	telegramMessage: {
		channelName: string;
		channelUsername: string | null;
		/** The channel actually polled — always non-null, used to re-fetch this message's media (attached media lives on the polled channel's own copy of the message, forward or not). */
		sourceChannelUsername: string;
		messageId: string;
		media: TelegramMediaRef[];
		/** Set when this message is a forward — the polled channel's own handle, e.g. "Forwarded by @X". */
		repostedByHandle: string | null;
	} | null;
	raw: unknown;
}

export interface ArticleSource {
	itemId: string;
	sourceName: string;
	link: string;
	publishedAt: string;
}

export interface MergedArticle {
	id: string;
	title: string;
	body: string;
	heroImage: { url: string; sourceItemId: string; selectionReason: string } | null;
	video: { url: string; provider?: string; embedUrl?: string; sourceItemId: string } | null;
	/** Nitter/Twitter-sourced articles only — the embed card's author info and attached media (see PostItem.svelte). Never set alongside video. */
	tweet: {
		authorName: string;
		authorHandle: string;
		avatarUrl: string | null;
		sourceItemId: string;
		media: TweetMediaItem[];
		repostedByHandle: string | null;
		quotedTweet: QuotedTweet | null;
		/** Set when this tweet is a reply — the parent tweet it is responding to. */
		repliedToTweet?: QuotedTweet | null;
	} | null;
	/** Telegram-sourced articles only — the embed card's channel info and attached media (see TelegramCard.svelte). Never set alongside video. */
	telegramMessage: {
		channelName: string;
		channelUsername: string | null;
		channelAvatarUrl: string | null;
		sourceItemId: string;
		media: TelegramMediaItem[];
		repostedByHandle: string | null;
	} | null;
	category: string[];
	geo: string | null;
	eventId: string | null;
	sourceCount: number;
	sources: ArticleSource[];
	publishedAt: string;
	updatedAt: string;
	mergeConfidence: number;
	tags: string[];
	threadId: string;
	previousArticleId: string | null;
	nextArticleId: string | null;
	/** True if any contributing source opted into "Push to Top Stories?" — gates the homepage feed, see articles.queryFeed. */
	topStories: boolean;
	/** True only for the AI-written periodic summary of a tracked event (see eventsRecap.ts) — distinguishes it from the individual articles published under the same eventId. */
	isRecap: boolean;
	/** Written by the AI from X/Telegram posts only (Wire's AI rewrite), so it stays in the Wire column though it has no post of its own. */
	fromPosts?: boolean;
	/** Which model wrote this article, how fast, and how long it took — null for a direct-published (single-source, no synthesis) article, which never ran through pipeline/synthesis.ts at all. */
	synthesisInfo: { model: string; genTokensPerSec: number | null; durationMs: number } | null;
}

export interface Tag {
	id: string;
	label: string;
	aliases: string[];
	slug: string;
	embedding: number[];
	firstSeenAt: string;
	lastSeenAt: string;
	articleCount: number;
	status: 'active' | 'expired';
}

export interface TrackedEvent {
	id: string;
	name: string;
	description: string;
	sourceIds: string[];
	/** Only items whose title/summary/body contain at least one of these (case-insensitive) qualify for this event — empty means "match everything from sourceIds", the original behavior. */
	keywords: string[];
	/** Hours between AI recaps, or null to turn recaps off entirely — e.g. an item that's just organizing a commit or torrent RSS feed under one nav entry, with nothing that needs periodically summarizing. Individual articles still publish immediately either way (see priorityQueue.ts); this only gates eventsRecap.ts's periodic wrap-up. */
	recapIntervalHours: 1 | 3 | 6 | 12 | 24 | null;
	active: boolean;
	/** Collapses into the "More »" nav tab instead of getting its own top-level tab — same idea as Category.isSpillover. */
	isSpillover: boolean;
	retentionOverrideDays: number | null;
	lastRecapAt: string | null;
	/** Set on every recap attempt, success or failure — distinct from lastRecapAt (success-only) so a failed attempt can back off instead of retrying on every single synthesis tick (see eventsRecap.ts's isDue). */
	lastRecapAttemptAt: string | null;
	/** Tone preset for this item's own recap, independent of the global Merge-tab synthesis style — see pipeline/synthesis.ts's STYLE_PRESETS. 'default' adds nothing on top of the base recap prompt. */
	recapStylePreset: 'default' | 'casual' | 'formal';
	/** Free-text instructions appended to the recap system prompt for this item specifically — e.g. "focus on military developments", "write as a full narrative, not bullet points". Empty string means no addendum. */
	recapCustomInstructions: string;
	createdAt: string;
}

export interface LocalRegion {
	id: string;
	name: string;
	sourceIds: string[];
	seasonal: boolean;
	activeMonths: number[] | null;
	createdAt: string;
}

export interface Category {
	id: string;
	name: string;
	priorityRank: number;
	isDefault: boolean;
	/** Hidden from /api/categories, /api/feed, and article detail for anyone without a valid private-access cookie. */
	isPrivate: boolean;
	/** Grouped into the nav's "More »" overflow page instead of getting its own top-level tab — see +layout.svelte and /more. */
	isSpillover: boolean;
	/** Skips clustering/AI synthesis for this category's items — each one publishes directly (own article, own source's text), same as YouTube/Nitter/Telegram items always do. See priorityQueue.ts's runSynthesisCycle. */
	disableAi: boolean;
}

export interface StockTicker {
	id: string;
	label: string;
	symbol: string;
	priorityRank: number;
	lastPrice: number | null;
	lastChangePercent: number | null;
	lastPolledAt: string | null;
	lastError: string | null;
	createdAt: string;
}

export interface Poe2WatchlistEntry {
	id: string;
	/** Opaque id from poe.ninja's exchange overview, e.g. "exalted" — not a display name. */
	baseCurrencyId: string;
	baseName: string;
	quoteCurrencyId: string;
	quoteName: string;
	priorityRank: number;
	/** 1 base = lastRate quote. */
	lastRate: number | null;
	/**
	 * % change over the last 24h, self-computed from poe2_rate_history since poe.ninja
	 * doesn't expose a matching change window (see poe2/poller.ts) — null when there
	 * isn't yet 24h of history (e.g. a pair just added).
	 */
	lastChange24h: number | null;
	lastPolledAt: string | null;
	lastError: string | null;
	createdAt: string;
}

/** A row in `installed_widgets` — the registry of both built-in and uploaded sidebar widgets (see widgets/registry.ts). */
export interface InstalledWidget {
	id: string;
	displayName: string;
	source: 'builtin' | 'uploaded';
	/** Builtin: the module's identifying path segment (e.g. 'weather', 'widgets/poe2'). Uploaded: the on-disk install directory, e.g. './data/widgets-installed/<id>'. */
	codePath: string;
	enabled: boolean;
	/** Shown only to visitors who have unlocked private access (see widgets/privacy.ts). */
	isPrivate: boolean;
	priorityRank: number;
	version: string;
	/** Self-reported by the plugin (WidgetPlugin.ownedTables) at install/load time — used by the uninstall safety-net sweep. */
	ownedTables: string[];
	/** Relative path (within the widget's install dir) to an optional pre-built browser JS bundle, served from /widget-assets/<id>/* and dynamic-import()ed by the sidebar's DynamicWidgetSlot. Null for a widget with no custom frontend (falls back to the generic report card). */
	frontendEntry: string | null;
	installedAt: string;
}

export interface Bookmark {
	id: string;
	name: string;
	url: string;
	priorityRank: number;
	isPrivate: boolean;
	createdAt: string;
}

/**
 * Storylines (see pipeline/storylines.ts): how articles are grouped into live storylines
 * and tracked-event developments, and how the board's storyline panel shows them. Stored
 * as one JSON column so a new knob never needs a migration; missing keys fall back to
 * DEFAULT_STORYLINE_SETTINGS. The similarity numbers are tuned for nomic-embed-text
 * (benchmarked 2026-11-17 against hand-labelled stories) - another embedding model has
 * its own similarity scale and needs them re-tuned.
 */
export interface StorylineSettings {
	/** Storylines shown at once on the board's panel; the rest rotate through. */
	rows: 1 | 2 | 3;
	/** Hybrid: one double-height storyline (bigger picture and headline) until `hybridSwitchAt` are open, then two ordinary rows. Overrides `rows`. */
	hybrid: boolean;
	hybridSwitchAt: number;
	rotateSeconds: number;
	/** Tracked events take part in the rotation as pinned storylines. */
	includeEvents: boolean;
	/** A storyline that gets a new update moves to the front at the next rotation. */
	jumpOnUpdate: boolean;
	pauseOnHover: boolean;
	/** Cosine similarity an article needs to a storyline's centroid to join it. Two loose articles start one at this + 0.04. */
	joinSimilarity: number;
	/** A storyline shows on the board once it has this many articles... */
	minItems: number;
	/** ...from at least this many distinct sources (each X / Telegram account counts as its own source). */
	minSources: number;
	/** How far back a new article looks for a loose article to start a storyline with. */
	seedWindowHours: number;
	/** Also require a shared specific name (place, person, organisation, route number) to join - stops look-alike stories from merging. */
	nameGuard: boolean;
	coolingHours: number;
	closeHours: number;
	maxLifetimeHours: number;
	/** Tracked-event developments: stricter join, and a short life so a busy stream can't chain into one blob. */
	eventJoinSimilarity: number;
	eventMaxHours: number;
	eventCloseHours: number;
	/** Subjects kept out of storylines altogether - see api/storylineFilters.ts. */
	filters: StorylineFilter[];
}

/** One unwanted subject: a storyline about `name`, or about any of the words attached to it, isn't shown. */
export interface StorylineFilter {
	name: string;
	words: string[];
	enabled: boolean;
	/** How long it runs each time it's switched on; null = until switched off by hand. */
	runFor: { amount: number; unit: 'hours' | 'days' | 'weeks' | 'months' } | null;
	/** When the running timer switches it off. Set by the server when it's switched on; null when off or untimed. */
	until: string | null;
}

/**
 * One board position. Column keys are 'cat:<categoryId>', 'wire' or 'general'; a slot with
 * several keys is one column that rotates through them every `rotateSeconds`.
 */
export interface BoardSlot {
	columns: string[];
	rotateSeconds: number;
}

export interface BoardLayout {
	/** Left to right. Empty means "not arranged yet" - the board derives the old default. */
	slots: BoardSlot[];
	/** Columns kept off the board (still reachable from their own page). */
	hidden: string[];
	/** Column colour overrides, by column key. */
	colors: Record<string, string>;
	/** A column with nothing new in 48 h joins the rotating column until something arrives. */
	autoRotateQuiet: boolean;
	/** Columns that don't fit the screen fold into the rotating column, right-most first. */
	autoFold: boolean;
}

export const DEFAULT_BOARD_LAYOUT: BoardLayout = { slots: [], hidden: [], colors: {}, autoRotateQuiet: true, autoFold: true };

export const DEFAULT_STORYLINE_SETTINGS: StorylineSettings = {
	rows: 2,
	hybrid: false,
	hybridSwitchAt: 10,
	rotateSeconds: 15,
	includeEvents: true,
	jumpOnUpdate: true,
	pauseOnHover: true,
	joinSimilarity: 0.74,
	minItems: 3,
	minSources: 2,
	seedWindowHours: 6,
	nameGuard: true,
	coolingHours: 2,
	closeHours: 5,
	maxLifetimeHours: 30,
	eventJoinSimilarity: 0.78,
	eventMaxHours: 3,
	eventCloseHours: 2,
	filters: []
};

/** One position in the widget row. More than one widget in a slot rotates through them on a timer. */
export interface WidgetSlot {
	widgets: string[];
	rotateSeconds: number;
}

export interface GlobalSettings {
	/** Master switch for the generative AI writer (admin → AI writer). Off: every item publishes as its own article with its source's text (runPassthroughCycle) and no recaps are written; the per-category "AI rewrite" toggles only matter while this is on. Embeddings (storylines, tags) run either way. */
	aiWriterEnabled: boolean;
	/** "AI rewrite" for the built-in General column (articles from sources with no column); categories carry their own disableAi. The Wire column (X/Telegram posts) never goes to the writer. */
	generalAiRewrite: boolean;
	/** "AI rewrite" for the built-in Wire column: off (the default), X and Telegram posts with no column publish as posted; on, they merge and rewrite like articles (queue/aiScope.ts). */
	wireAiRewrite: boolean;
	mergeStrictness: 1 | 2 | 3 | 4 | 5;
	holdBeforePublishMinutes: number;
	tagDedupThreshold: number;
	tagExpiryDays: number;
	followUpMinHoursSinceLast: number;
	followUpMinNewSources: number;
	/** Inference server used for embedding/clustering calls — independent of the synthesis connection below, so each can point at a different Ollama install. */
	embeddingServiceHost: string;
	embeddingServicePort: number;
	/** Inference server used for article synthesis/recap/tag-extraction calls. */
	synthesisServiceHost: string;
	synthesisServicePort: number;
	selectedModels: { embedding: string; synthesis: string };
	/** How tweet media (attached photos, avatars) is served for Nitter sources — see pipeline/publish.ts's resolveTweetMedia. */
	nitterMediaMode: 'self-host' | 'proxy' | 'direct';
	/** How tweet media (attached photos, avatars) is served for twscrape X/Twitter sources. */
	twitterMediaMode: 'self-host' | 'proxy' | 'direct';
	/** Whether twscrape X/Twitter sources also enrich/sanitize tweets through fxtwitter/vxtwitter. */
	twitterUseVxtwitter: boolean;
	/** Minimum remaining X API quota to keep in reserve per account/endpoint before rotating to another account or waiting for reset. */
	twitterRateLimitReserve: number;
	/** Base URL of the fxtwitter/vxtwitter-compatible enrichment API — defaults to the public instance, overridable for a self-hosted FixTweet/vxtwitter mirror. */
	fxtwitterBaseUrl: string;
	/** Preferred Nitter instance, admin-set in Connections — prefills new Nitter sources' feed URL (SourcesTab.svelte) rather than being fetched from directly; each source's own URL is still what's actually polled. Defaults to the public nitter.net instance. */
	nitterInstanceUrl: string;
	/** How Telegram message media (attached photos/videos, channel avatars) is served — see pipeline/publish.ts's resolveTelegramMedia. No "direct" option: Telegram has no public hotlinkable media URL, bytes only come from the authenticated MTProto session. */
	telegramMediaMode: 'self-host' | 'proxy';
	/** Tone preset applied to every AI-synthesized article/recap (see pipeline/synthesis.ts's STYLE_PRESETS) — 'default' is the original neutral wire-service tone with no addendum. Never applies to single-source items, which always publish verbatim without going through the AI at all. */
	synthesisStylePreset: 'default' | 'casual' | 'formal';
	/** Free-text instructions appended to the synthesis system prompt alongside the style preset — e.g. "keep it under 3 sentences per paragraph". Empty string means no addendum. */
	synthesisCustomInstructions: string;
	/** Total context window (prompt + response) requested from Ollama for every synthesis/recap/tag-extraction call — see inference/ollama-provider.ts's DEFAULT_NUM_CTX for why this is ever explicit at all, and the Models tab for the admin-facing slider (bounded by the selected synthesis model's own reported max, when Ollama exposes it). */
	synthesisNumCtx: number;
	/** Max tokens the model is allowed to generate per synthesis/recap call — too low silently truncates the output mid-sentence rather than erroring (this is what a "cut off" recap/article means). Recaps in particular need real headroom: they're asked to summarize many source articles into several paragraphs, unlike a same-story merge. */
	synthesisNumPredict: number;
	/** Sends think:false on every synthesis/recap generate() call — reasoning models (Qwen3, DeepSeek-R1, etc.) otherwise spend part of their response budget on a hidden <think> pass before writing anything, which is pure overhead for a rewrite/merge task (no logic/math to reason through) and directly eats into real generation time. Ignored harmlessly if the selected synthesis model doesn't support reasoning at all. Left as an explicit opt-in rather than always-on since it depends on which model is selected — see the Models tab. */
	synthesisDisableThinking: boolean;
	/** Language every synthesized article/recap must be written in (Models tab). Pinned explicitly because a multilingual model will occasionally sample a foreign-script token mid-generation and then continue in that language for the rest of the response — see pipeline/synthesis.ts's languageDirective and findScriptViolation, which instruct on it and then verify it. */
	synthesisLanguage: string;
	/** Per-widget enable flags — see admin/settings' consolidated "Widgets" tab. Weather/Stocks/PoE2's backend pollers (scheduler.ts) are gated on these too, not just sidebar visibility; Bookmarks has no poller so its flag only affects the sidebar. */
	widgets: {
		weather: boolean;
		stocks: boolean;
		bookmarks: boolean;
		poe2: boolean;
	};
	/** Sidebar widget display order (every installed widget, built-in or uploaded), admin-sortable via the Widgets tab's up/down arrows — mirrors installed_widgets.priority_rank exactly, mirrored exactly by Sidebar.svelte. */
	widgetOrder: string[];
	/** Widget row layout. Empty means "derive from widgetOrder" (see api/public.ts's resolveWidgetSlots). */
	widgetSlots: WidgetSlot[];
	storylines: StorylineSettings;
	/** The home board's columns: order, which rotate together, colours, what's hidden - the admin Board tab. */
	boardLayout: BoardLayout;
	retention: {
		publishedArticleMaxAgeDays: number | null;
		rawItemMaxAgeDays: number | null;
		storageCapEnabled: boolean;
		storageCapValue: number;
		storageCapUnit: 'MB' | 'GB';
	};
}
