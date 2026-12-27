// Uses Node's built-in node:sqlite (experimental as of Node 22) — no native dependency
// to compile, which matters on the target hardware (i5-6600K, no GPU) as much as it
// matters for keeping the backend lightweight in general.
//
// If node:sqlite's API changes in a future Node version, `better-sqlite3` is a drop-in
// alternative with a near-identical synchronous API — see project-structure.md.

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

const DB_PATH = process.env.DB_PATH || './data/homefeed.db';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
// Two threads open this file (the API on the main thread, the pipeline in its worker - see
// worker/client.ts), each with its own connection. In WAL, readers never wait for the
// writer, but two writers do: without a timeout the second gets SQLITE_BUSY at once. With
// it, the later writer waits (synchronously, on its own thread) up to 5 s for the lock.
db.exec('PRAGMA busy_timeout = 5000;');

let txDepth = 0;
/**
 * Runs `fn` in one transaction: a single commit (one disk sync) however many rows it
 * writes. node:sqlite is synchronous and runs on the event loop, so a bulk delete done as
 * thousands of separate auto-commits froze the whole server for minutes (deleting a
 * 1,500-item source, 2026-11-20). Nested calls join the outer transaction.
 */
export function inTransaction<T>(fn: () => T): T {
	if (txDepth > 0) return fn();
	db.exec('BEGIN IMMEDIATE');
	txDepth++;
	try {
		const out = fn();
		db.exec('COMMIT');
		return out;
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	} finally {
		txDepth--;
	}
}

/** How long one transaction of {@link inChunkedTransactions} should hold the write lock, commit included. */
const CHUNK_BUDGET_MS = 150;
/** The pause between batches: long enough for the other thread's waiting write to get the lock. */
const CHUNK_GAP_MS = 25;

/**
 * Runs `fn` over `items` in a series of short transactions, pausing between them. For long
 * pipeline jobs (retention, bulk deletes): one huge transaction would hold the write lock
 * for seconds, and every admin save on the API thread waits that long, synchronously, for
 * it (busy_timeout above).
 *
 * `size` is only the first batch's item count. The lock is held through COMMIT, which for
 * big rows (article bodies) costs more than the deletes themselves and depends on the
 * disk, so each batch is resized from how long the previous transaction took in total:
 * halved when it ran over CHUNK_BUDGET_MS, doubled when it used under half. The pause is a
 * real timer, not setImmediate: SQLite's busy handler retries on its own schedule (up to
 * 100 ms apart), so a gap of microseconds would almost never line up with it.
 *
 * Not atomic as a whole - each batch is. `fn` returning false stops early (the current
 * batch still commits).
 */
export async function inChunkedTransactions<T>(items: T[], size: number, fn: (item: T) => void | false): Promise<void> {
	let i = 0;
	let batch = Math.max(1, size);
	let stop = false;
	while (i < items.length && !stop) {
		const started = Date.now();
		inTransaction(() => {
			const end = Math.min(i + batch, items.length);
			while (i < end) {
				if (fn(items[i++]) === false) {
					stop = true;
					break;
				}
				if (Date.now() - started >= CHUNK_BUDGET_MS) break;
			}
		});
		const took = Date.now() - started;
		if (took > CHUNK_BUDGET_MS) batch = Math.max(1, Math.floor(batch / 2));
		else if (took < CHUNK_BUDGET_MS / 2) batch = Math.min(batch * 2, 100_000);
		if (i < items.length && !stop) await new Promise((r) => setTimeout(r, CHUNK_GAP_MS));
	}
}

export function migrate() {
	const tableExists = (name: string) =>
		!!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);

	// Renames oldName to newName, but only if newName isn't already taken — a DB that's
	// been through an interrupted migration, or an earlier build of the widget system
	// that created the widget_<id>_-named table directly (e.g. via plugin.migrate()'s
	// CREATE TABLE IF NOT EXISTS running before this rename ever got a chance to), can
	// end up with both names present. In that case the widget_<id>_-named table is the
	// one actually in use (every read/write goes through it), so the old-named leftover
	// is just dropped rather than failing outright on the name collision.
	const renameTableIfSafe = (oldName: string, newName: string) => {
		if (!tableExists(oldName)) return;
		if (tableExists(newName)) {
			db.exec(`DROP TABLE "${oldName}";`);
			return;
		}
		db.exec(`ALTER TABLE "${oldName}" RENAME TO "${newName}";`);
	};

	// Admin auth moved from username/password + sessions to a per-launch API key (see
	// api/apiKey.ts, api/auth.ts) — these tables, and any stored password hash or live
	// session in them, have no further purpose and are dropped rather than left as
	// orphaned schema/data.
	db.exec('DROP TABLE IF EXISTS admin_users;');
	db.exec('DROP TABLE IF EXISTS sessions;');

	// PoE2 watchlist model changed from "value quoted in one primary currency" to arbitrary
	// currency pairs (base/quote) — the old single-currency rows can't be mapped onto a pair,
	// so the table is dropped and rebuilt fresh below rather than migrated column-by-column.
	const poe2WatchlistCols = db.prepare(`PRAGMA table_info(poe2_watchlist)`).all() as { name: string }[];
	if (poe2WatchlistCols.some((c) => c.name === 'currency_id')) {
		db.exec('DROP TABLE IF EXISTS poe2_watchlist;');
	}

	// PoE2 moved into the pluggable-widget system (backend/src/widgets/poe2/) and its
	// schema now follows the widget_<id>_ naming convention its plugin.migrate() owns —
	// a plain rename (metadata-only in SQLite, no row copy) rather than grandfathering
	// the old names in via an exceptions list, since it's cheap and PoE2 is meant to be
	// the reference implementation of the convention it establishes.
	renameTableIfSafe('poe2_watchlist', 'widget_poe2_watchlist');
	renameTableIfSafe('poe2_rate_history', 'widget_poe2_rate_history');
	db.exec('DROP INDEX IF EXISTS idx_poe2_rate_history_watchlist;');

	// Stocks and Bookmarks moved into the pluggable-widget system too (backend/src/widgets/
	// stocks/, widgets/bookmarks/) — same plain-rename treatment as PoE2 above, now owned by
	// each widget's own plugin.migrate() instead of this file's CREATE TABLE block.
	renameTableIfSafe('stock_tickers', 'widget_stocks_tickers');
	// "bookmarks" is generic enough to collide with something else entirely — check for the
	// old bookmarks shape specifically (its distinctive is_private column) before renaming.
	const oldBookmarksCols = db.prepare(`PRAGMA table_info(bookmarks)`).all() as { name: string }[];
	if (oldBookmarksCols.some((c) => c.name === 'is_private')) {
		renameTableIfSafe('bookmarks', 'widget_bookmarks_items');
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS sources (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			type TEXT NOT NULL, -- rss | api | telegram | youtube | nitter
			category TEXT NOT NULL DEFAULT '[]', -- JSON array
			url TEXT,
			config TEXT NOT NULL DEFAULT '{}', -- JSON: apiKey, telegramChannelId, authHeaders
			poll_interval_minutes INTEGER NOT NULL DEFAULT 15,
			enabled INTEGER NOT NULL DEFAULT 1,
			push_to_top_stories INTEGER NOT NULL DEFAULT 0, -- opt-in: keeps the homepage from being flooded by every ingested source
			last_polled_at TEXT,
			last_error TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS content_items (
			id TEXT PRIMARY KEY,
			source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
			type TEXT NOT NULL DEFAULT 'article',
			title TEXT NOT NULL,
			summary TEXT NOT NULL DEFAULT '',
			body TEXT,
			images TEXT NOT NULL DEFAULT '[]', -- JSON
			videos TEXT NOT NULL DEFAULT '[]', -- JSON
			link TEXT NOT NULL,
			published_at TEXT NOT NULL,
			fetched_at TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '[]', -- JSON, raw extracted tag labels pre-dedup
			geo TEXT,
			embedding TEXT, -- JSON float array
			event_id TEXT,
			cluster_id TEXT, -- set once assigned to a cluster awaiting synthesis
			tweet TEXT, -- JSON {id, authorName, authorHandle, avatarUrl}, nitter-sourced items only
			telegram_message TEXT, -- JSON {channelName, channelUsername, channelAvatarUrl, messageId, media}, telegram-sourced items only
			raw TEXT -- JSON, original payload
		);
		CREATE INDEX IF NOT EXISTS idx_content_items_source ON content_items(source_id);
		CREATE INDEX IF NOT EXISTS idx_content_items_cluster ON content_items(cluster_id);
		CREATE INDEX IF NOT EXISTS idx_content_items_published ON content_items(published_at);
		-- The poller's dedupe check (existsByLink) runs once per fetched item, synchronously. Without
		-- this it full-scans the table (~300 ms at 30k rows / 1.1 GB) and blocks the event loop for
		-- seconds per feed, which stalled every API request and SSR render.
		CREATE INDEX IF NOT EXISTS idx_content_items_link ON content_items(link);

		CREATE TABLE IF NOT EXISTS merged_articles (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			body TEXT NOT NULL,
			hero_image TEXT, -- JSON {url, sourceItemId, selectionReason}
			video TEXT, -- JSON
			category TEXT NOT NULL DEFAULT '[]', -- JSON
			geo TEXT,
			event_id TEXT,
			source_count INTEGER NOT NULL DEFAULT 1,
			sources TEXT NOT NULL DEFAULT '[]', -- JSON, copied at publish time (see schema doc)
			published_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			merge_confidence REAL NOT NULL DEFAULT 1.0,
			tags TEXT NOT NULL DEFAULT '[]', -- JSON tag ids
			thread_id TEXT NOT NULL,
			previous_article_id TEXT,
			next_article_id TEXT,
			top_stories INTEGER NOT NULL DEFAULT 0, -- true if any contributing source opted into "Push to Top Stories?"
			tweet TEXT, -- JSON {authorName, authorHandle, avatarUrl, sourceItemId}, nitter-sourced articles only
			telegram_message TEXT, -- JSON {channelName, channelUsername, channelAvatarUrl, sourceItemId, media}, telegram-sourced articles only
			is_recap INTEGER NOT NULL DEFAULT 0 -- true only for the AI-written periodic summary of a tracked event, see eventsRecap.ts
		);
		CREATE INDEX IF NOT EXISTS idx_articles_published ON merged_articles(published_at);
		CREATE INDEX IF NOT EXISTS idx_articles_thread ON merged_articles(thread_id);

		CREATE TABLE IF NOT EXISTS media_assets (
			id TEXT PRIMARY KEY,
			source_url TEXT NOT NULL,
			local_path TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			downloaded_at TEXT NOT NULL,
			tier TEXT NOT NULL, -- candidate | published
			content_item_id TEXT,
			article_id TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_media_tier ON media_assets(tier);
		CREATE INDEX IF NOT EXISTS idx_media_article ON media_assets(article_id);
		CREATE INDEX IF NOT EXISTS idx_media_item ON media_assets(content_item_id);

		CREATE TABLE IF NOT EXISTS tags (
			id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			aliases TEXT NOT NULL DEFAULT '[]', -- JSON
			slug TEXT NOT NULL UNIQUE,
			embedding TEXT NOT NULL DEFAULT '[]', -- JSON
			first_seen_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL,
			article_count INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active' -- active | expired
		);

		CREATE TABLE IF NOT EXISTS tracked_events (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			source_ids TEXT NOT NULL DEFAULT '[]', -- JSON
			keywords TEXT NOT NULL DEFAULT '[]', -- JSON string array — empty means "match everything from source_ids"
			recap_interval_hours INTEGER, -- hours between AI recaps; NULL = recaps off for this item
			active INTEGER NOT NULL DEFAULT 1,
			is_spillover INTEGER NOT NULL DEFAULT 0,
			retention_override_days INTEGER,
			last_recap_at TEXT,
			recap_style_preset TEXT NOT NULL DEFAULT 'default', -- default | casual | formal — this item's own recap tone, independent of the global Merge-tab style (see pipeline/synthesis.ts)
			recap_custom_instructions TEXT NOT NULL DEFAULT '', -- free-text addendum for this item's recap prompt specifically
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS local_regions (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			source_ids TEXT NOT NULL DEFAULT '[]', -- JSON
			seasonal INTEGER NOT NULL DEFAULT 0,
			active_months TEXT, -- JSON int array or null
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS categories (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			priority_rank INTEGER NOT NULL,
			is_default INTEGER NOT NULL DEFAULT 0,
			is_private INTEGER NOT NULL DEFAULT 0,
			is_spillover INTEGER NOT NULL DEFAULT 0, -- collapsed into the nav's "More »" overflow page instead of its own tab
			disable_ai INTEGER NOT NULL DEFAULT 0 -- skip clustering/synthesis for this category's items; publish each one directly
		);

		CREATE TABLE IF NOT EXISTS logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			timestamp TEXT NOT NULL,
			level TEXT NOT NULL, -- info | warn | error
			source TEXT NOT NULL, -- e.g. 'poller', 'scheduler', 'synthesis', 'retention'
			message TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp);

		-- Per-synthesis-call benchmark history (Logs tab) — deliberately separate from the
		-- logs table above: that one is a pruned, message-only rolling log; this is
		-- structured numeric data (tokens/sec, duration) meant to accumulate so different
		-- models/hardware can be compared over time, so it's never pruned automatically.
		-- article_id is NOT a real foreign key (same convention as merged_articles.sources
		-- being a copied JSON blob, not a live reference) — a benchmark row should survive
		-- its article being deleted by retention, so article_title is denormalized here too.
		CREATE TABLE IF NOT EXISTS synthesis_runs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			timestamp TEXT NOT NULL,
			kind TEXT NOT NULL, -- 'merge' | 'recap'
			article_id TEXT,
			article_title TEXT NOT NULL,
			source_count INTEGER NOT NULL,
			model TEXT NOT NULL,
			num_ctx INTEGER NOT NULL,
			num_predict INTEGER NOT NULL,
			prompt_tokens INTEGER,
			prompt_tokens_per_sec REAL,
			gen_tokens INTEGER,
			gen_tokens_per_sec REAL,
			total_duration_ms INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_synthesis_runs_timestamp ON synthesis_runs(timestamp);

		CREATE TABLE IF NOT EXISTS global_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1), -- singleton row
			merge_strictness INTEGER NOT NULL DEFAULT 3,
			hold_before_publish_minutes INTEGER NOT NULL DEFAULT 30,
			tag_dedup_threshold REAL NOT NULL DEFAULT 0.82,
			tag_expiry_days INTEGER NOT NULL DEFAULT 21,
			follow_up_min_hours_since_last INTEGER NOT NULL DEFAULT 6,
			follow_up_min_new_sources INTEGER NOT NULL DEFAULT 2,
			ai_service_host TEXT NOT NULL DEFAULT 'http://localhost',
			ai_service_port INTEGER NOT NULL DEFAULT 11434,
			selected_models TEXT NOT NULL DEFAULT '{}', -- JSON {embedding, image, synthesis}
			published_article_max_age_days INTEGER,
			raw_item_max_age_days INTEGER DEFAULT 7,
			storage_cap_enabled INTEGER NOT NULL DEFAULT 1,
			storage_cap_value INTEGER NOT NULL DEFAULT 500,
			storage_cap_unit TEXT NOT NULL DEFAULT 'GB',
			nitter_media_mode TEXT NOT NULL DEFAULT 'proxy', -- self-host | proxy | direct
			fxtwitter_base_url TEXT NOT NULL DEFAULT 'https://api.fxtwitter.com',
			nitter_instance_url TEXT NOT NULL DEFAULT 'https://nitter.net', -- admin's preferred instance, prefills new Nitter sources (Connections tab)
			telegram_media_mode TEXT NOT NULL DEFAULT 'self-host', -- self-host | proxy (no "direct" — Telegram has no public hotlinkable media URL)
			synthesis_style_preset TEXT NOT NULL DEFAULT 'default', -- default | casual | formal — see pipeline/synthesis.ts's STYLE_PRESETS
			synthesis_custom_instructions TEXT NOT NULL DEFAULT '', -- free-text addendum appended to the synthesis system prompt, on top of the preset
			synthesis_num_ctx INTEGER NOT NULL DEFAULT 8192, -- admin-tunable context window (Models tab) — see inference/ollama-provider.ts's DEFAULT_NUM_CTX
			synthesis_num_predict INTEGER NOT NULL DEFAULT 700, -- admin-tunable max response length — too low silently truncates output mid-sentence
			synthesis_language TEXT NOT NULL DEFAULT 'English', -- output language every article/recap is written in (Models tab) — see pipeline/synthesis.ts
			widget_weather_enabled INTEGER NOT NULL DEFAULT 1,
			widget_stocks_enabled INTEGER NOT NULL DEFAULT 1,
			widget_bookmarks_enabled INTEGER NOT NULL DEFAULT 1,
			bookmarks_columns INTEGER NOT NULL DEFAULT 1, -- 1 | 2 | 3 — sidebar/admin bookmark list layout width
			widget_poe2_enabled INTEGER NOT NULL DEFAULT 1,
			widget_order TEXT NOT NULL DEFAULT '["weather","stocks","poe2","bookmarks"]', -- JSON array, admin-sortable via the Widgets tab
			weather_location_name TEXT,
			weather_latitude REAL,
			weather_longitude REAL,
			weather_unit TEXT NOT NULL DEFAULT 'fahrenheit', -- celsius | fahrenheit
			weather_wind_unit TEXT NOT NULL DEFAULT 'mph', -- mph | kph
			weather_pressure_unit TEXT NOT NULL DEFAULT 'inHg', -- inHg | hPa
			-- JSON {temp, feelsLike, conditionText, icon, humidity, precipitationChance,
			-- windSpeed, windDirection, pressure, sunrise, sunset}, NULL pre-first-poll
			weather_current TEXT,
			weather_hourly TEXT NOT NULL DEFAULT '[]', -- JSON array
			weather_daily TEXT NOT NULL DEFAULT '[]', -- JSON array
			weather_alerts TEXT NOT NULL DEFAULT '[]', -- JSON array — active NWS alerts for the configured location, US-only (see weather/client.ts)
			weather_updated_at TEXT, -- ISO timestamp, NULL pre-first-poll
			poe2_league_id TEXT,
			poe2_league_name TEXT,
			poe2_updated_at TEXT
		);

		-- Generic config/cache store for pluggable widgets (see widgets/types.ts,
		-- storage/db/widgetKv.ts) — lets a widget stay fully prunable by widget_id alone on
		-- uninstall without a bespoke table for simple key/value state.
		CREATE TABLE IF NOT EXISTS widget_kv (
			widget_id TEXT NOT NULL,
			key TEXT NOT NULL,
			value TEXT NOT NULL, -- JSON
			updated_at TEXT NOT NULL,
			PRIMARY KEY (widget_id, key)
		);

		-- Registry of installed sidebar widgets, both built-in (weather/stocks/bookmarks,
		-- and poe2 as the pluggable reference implementation) and uploaded (see
		-- widgets/registry.ts, widgets/install.ts). Replaces the old closed
		-- widgets/widgetOrder unions on global_settings — see storage/db/settings.ts.
		CREATE TABLE IF NOT EXISTS installed_widgets (
			id TEXT PRIMARY KEY,
			display_name TEXT NOT NULL,
			source TEXT NOT NULL, -- 'builtin' | 'uploaded'
			code_path TEXT NOT NULL, -- builtin: identifying module path segment; uploaded: on-disk install dir under ./data/
			enabled INTEGER NOT NULL DEFAULT 1,
			priority_rank INTEGER NOT NULL,
			version TEXT NOT NULL DEFAULT '1.0.0',
			owned_tables TEXT NOT NULL DEFAULT '[]', -- JSON array, self-reported by the plugin — used by the uninstall safety-net sweep
			frontend_entry TEXT, -- relative path to an optional pre-built browser JS bundle, served from /widget-assets/<id>/*
			installed_at TEXT NOT NULL
		);

		-- Singleton row (see storage/crypto.ts) — encrypted Telegram API credentials and
		-- the resulting login session. Deliberately its own table, not part of
		-- global_settings, so these encrypted blobs never ride along in the generic
		-- GET /api/admin/settings payload.
		CREATE TABLE IF NOT EXISTS telegram_credentials (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			api_id_enc TEXT,
			api_hash_enc TEXT,
			session_enc TEXT,
			phone_enc TEXT
		);
	`);

	const existingTelegramCreds = db.prepare('SELECT id FROM telegram_credentials WHERE id = 1').get();
	if (!existingTelegramCreds) {
		db.prepare('INSERT INTO telegram_credentials (id) VALUES (1)').run();
	}

	// Seed the singleton settings row if it doesn't exist yet.
	const existing = db.prepare('SELECT id FROM global_settings WHERE id = 1').get();
	if (!existing) {
		db.prepare(
			`INSERT INTO global_settings (id, selected_models) VALUES (1, '{"embedding":"nomic-embed-text","synthesis":"qwen2.5:7b-instruct-q4_K_M"}')`
		).run();
	}

	// Backfill new columns for installs seeded before they existed — node:sqlite's
	// CREATE TABLE IF NOT EXISTS doesn't add columns to an already-existing table.
	const hasColumn = (table: string, column: string) =>
		(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
	if (!hasColumn('sources', 'push_to_top_stories')) {
		db.exec('ALTER TABLE sources ADD COLUMN push_to_top_stories INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('merged_articles', 'top_stories')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN top_stories INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('content_items', 'tweet')) {
		db.exec('ALTER TABLE content_items ADD COLUMN tweet TEXT');
	}
	if (!hasColumn('merged_articles', 'tweet')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN tweet TEXT');
	}
	if (!hasColumn('global_settings', 'nitter_media_mode')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN nitter_media_mode TEXT NOT NULL DEFAULT 'proxy'");
	}
	if (!hasColumn('global_settings', 'fxtwitter_base_url')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN fxtwitter_base_url TEXT NOT NULL DEFAULT 'https://api.fxtwitter.com'");
	}
	if (!hasColumn('global_settings', 'nitter_instance_url')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN nitter_instance_url TEXT NOT NULL DEFAULT 'https://nitter.net'");
	}
	// A private widget is shown only to visitors who unlocked private access (the same
	// password as private categories) - see api/public.ts and widgets/privacy.ts.
	if (!hasColumn('installed_widgets', 'is_private')) {
		db.exec('ALTER TABLE installed_widgets ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('categories', 'is_private')) {
		db.exec('ALTER TABLE categories ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('categories', 'is_spillover')) {
		db.exec('ALTER TABLE categories ADD COLUMN is_spillover INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('categories', 'disable_ai')) {
		db.exec('ALTER TABLE categories ADD COLUMN disable_ai INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('content_items', 'telegram_message')) {
		db.exec('ALTER TABLE content_items ADD COLUMN telegram_message TEXT');
	}
	if (!hasColumn('merged_articles', 'telegram_message')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN telegram_message TEXT');
	}
	if (!hasColumn('global_settings', 'telegram_media_mode')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN telegram_media_mode TEXT NOT NULL DEFAULT 'self-host'");
	}
	if (!hasColumn('tracked_events', 'keywords')) {
		db.exec("ALTER TABLE tracked_events ADD COLUMN keywords TEXT NOT NULL DEFAULT '[]'");
	}
	if (!hasColumn('tracked_events', 'is_spillover')) {
		db.exec('ALTER TABLE tracked_events ADD COLUMN is_spillover INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('tracked_events', 'recap_interval_hours')) {
		db.exec('ALTER TABLE tracked_events ADD COLUMN recap_interval_hours INTEGER');
	}
	if (!hasColumn('tracked_events', 'recap_style_preset')) {
		db.exec("ALTER TABLE tracked_events ADD COLUMN recap_style_preset TEXT NOT NULL DEFAULT 'default'");
	}
	if (!hasColumn('tracked_events', 'recap_custom_instructions')) {
		db.exec("ALTER TABLE tracked_events ADD COLUMN recap_custom_instructions TEXT NOT NULL DEFAULT ''");
	}
	if (!hasColumn('merged_articles', 'is_recap')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN is_recap INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('global_settings', 'weather_unit')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN weather_location_name TEXT');
		db.exec('ALTER TABLE global_settings ADD COLUMN weather_latitude REAL');
		db.exec('ALTER TABLE global_settings ADD COLUMN weather_longitude REAL');
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_unit TEXT NOT NULL DEFAULT 'fahrenheit'");
		db.exec('ALTER TABLE global_settings ADD COLUMN weather_current TEXT');
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_hourly TEXT NOT NULL DEFAULT '[]'");
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_daily TEXT NOT NULL DEFAULT '[]'");
		db.exec('ALTER TABLE global_settings ADD COLUMN weather_updated_at TEXT');
	}
	if (!hasColumn('global_settings', 'weather_wind_unit')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_wind_unit TEXT NOT NULL DEFAULT 'mph'");
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_pressure_unit TEXT NOT NULL DEFAULT 'inHg'");
		db.exec("ALTER TABLE global_settings ADD COLUMN weather_alerts TEXT NOT NULL DEFAULT '[]'");
	}
	if (!hasColumn('global_settings', 'poe2_league_id')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN poe2_league_id TEXT');
		db.exec('ALTER TABLE global_settings ADD COLUMN poe2_league_name TEXT');
		db.exec('ALTER TABLE global_settings ADD COLUMN poe2_updated_at TEXT');
	}
	if (!hasColumn('global_settings', 'widget_weather_enabled')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN widget_weather_enabled INTEGER NOT NULL DEFAULT 1');
		db.exec('ALTER TABLE global_settings ADD COLUMN widget_stocks_enabled INTEGER NOT NULL DEFAULT 1');
		db.exec('ALTER TABLE global_settings ADD COLUMN widget_bookmarks_enabled INTEGER NOT NULL DEFAULT 1');
		db.exec('ALTER TABLE global_settings ADD COLUMN widget_poe2_enabled INTEGER NOT NULL DEFAULT 1');
	}
	if (!hasColumn('global_settings', 'widget_order')) {
		db.exec(
			`ALTER TABLE global_settings ADD COLUMN widget_order TEXT NOT NULL DEFAULT '["weather","stocks","poe2","bookmarks"]'`
		);
	}
	if (!hasColumn('installed_widgets', 'frontend_entry')) {
		db.exec('ALTER TABLE installed_widgets ADD COLUMN frontend_entry TEXT');
	}
	if (!hasColumn('global_settings', 'synthesis_style_preset')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN synthesis_style_preset TEXT NOT NULL DEFAULT 'default'");
	}
	if (!hasColumn('global_settings', 'synthesis_custom_instructions')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN synthesis_custom_instructions TEXT NOT NULL DEFAULT ''");
	}
	if (!hasColumn('global_settings', 'synthesis_num_ctx')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN synthesis_num_ctx INTEGER NOT NULL DEFAULT 8192');
	}
	if (!hasColumn('global_settings', 'synthesis_num_predict')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN synthesis_num_predict INTEGER NOT NULL DEFAULT 700');
	}
	if (!hasColumn('global_settings', 'synthesis_language')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN synthesis_language TEXT NOT NULL DEFAULT 'English'");
	}
	if (!hasColumn('global_settings', 'bookmarks_columns')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN bookmarks_columns INTEGER NOT NULL DEFAULT 1');
	}
	if (!hasColumn('global_settings', 'embedding_service_host')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN embedding_service_host TEXT NOT NULL DEFAULT 'http://localhost'");
		db.exec('ALTER TABLE global_settings ADD COLUMN embedding_service_port INTEGER NOT NULL DEFAULT 11434');
		db.exec("ALTER TABLE global_settings ADD COLUMN synthesis_service_host TEXT NOT NULL DEFAULT 'http://localhost'");
		db.exec('ALTER TABLE global_settings ADD COLUMN synthesis_service_port INTEGER NOT NULL DEFAULT 11434');
		// One-time carry-forward so an existing install's already-configured shared connection
		// isn't silently lost on upgrade — ai_service_host/ai_service_port stay in place,
		// unread from here on (this file's established convention: never drop a column).
		db.exec(`UPDATE global_settings SET
			embedding_service_host = ai_service_host, embedding_service_port = ai_service_port,
			synthesis_service_host = ai_service_host, synthesis_service_port = ai_service_port
			WHERE id = 1`);
	}
	if (!hasColumn('global_settings', 'synthesis_disable_thinking')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN synthesis_disable_thinking INTEGER NOT NULL DEFAULT 0');
	}
	// Public-facing attribution for a merged/recap article — which model wrote it, how
	// fast, how long it took. NULL for a direct-published (single-source, no synthesis)
	// article, which never ran through this path at all. This duplicates data already
	// logged in synthesis_runs (an unpruned benchmark history, admin-only), but that
	// table isn't meant to be joined per-article-view — this is denormalized onto the
	// article itself the same way hero_image/video already are, set once at publish
	// time from the exact same GenerateStats (see pipeline/publish.ts).
	if (!hasColumn('merged_articles', 'synthesis_model')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN synthesis_model TEXT');
		db.exec('ALTER TABLE merged_articles ADD COLUMN synthesis_gen_tokens_per_sec REAL');
		db.exec('ALTER TABLE merged_articles ADD COLUMN synthesis_duration_ms INTEGER');
	}
	// Tracks every recap attempt, success or failure — see eventsRecap.ts's isDue,
	// which uses this to back off after a failure instead of retrying a persistently
	// malformed recap on every single synthesis tick (a real production incident: one
	// stuck event hammered the only inference slot for 6+ hours straight, blocking
	// every other merge/recap during each 10+ minute attempt).
	if (!hasColumn('tracked_events', 'last_recap_attempt_at')) {
		db.exec('ALTER TABLE tracked_events ADD COLUMN last_recap_attempt_at TEXT');
	}

	// Storylines (see pipeline/storylines.ts). Each published article is embedded once, by
	// the storyline tick, and the vector kept on the article itself - so storylines work
	// whether or not the AI writer runs (content_items.embedding is only ever filled on the
	// synthesis path). storyline_checked_at marks an article as processed either way, so the
	// tick never re-embeds it.
	if (!hasColumn('merged_articles', 'embedding')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN embedding TEXT');
		db.exec('ALTER TABLE merged_articles ADD COLUMN storyline_checked_at TEXT');
	}
	// The first release marked pre-storyline articles 'skipped' and never grouped them; they
	// are now the historical pass's queue.
	db.exec("UPDATE merged_articles SET storyline_checked_at = 'backfill' WHERE storyline_checked_at = 'skipped'");
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_articles_storyline_checked ON merged_articles(storyline_checked_at);
		CREATE INDEX IF NOT EXISTS idx_articles_event ON merged_articles(event_id, published_at);

		-- scope is 'news' for ordinary storylines, or 'event:<trackedEventId>' for a tracked
		-- event's developments. State (live / cooling / closed) isn't stored: it follows from
		-- first_item_at / last_item_at and the admin's lifecycle settings at read time.
		CREATE TABLE IF NOT EXISTS storylines (
			id TEXT PRIMARY KEY,
			scope TEXT NOT NULL,
			tag TEXT NOT NULL DEFAULT '',
			label_article_id TEXT,
			centroid TEXT NOT NULL, -- JSON float array, normalised
			first_item_at TEXT NOT NULL,
			last_item_at TEXT NOT NULL,
			item_count INTEGER NOT NULL DEFAULT 0,
			source_count INTEGER NOT NULL DEFAULT 0,
			continues_id TEXT, -- the closed storyline this one picked up from, if any
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_storylines_scope_last ON storylines(scope, last_item_at);

		-- An article belongs to at most one storyline. Deleting the article (retention)
		-- drops its membership; the storyline tick removes storylines left empty.
		CREATE TABLE IF NOT EXISTS storyline_items (
			article_id TEXT PRIMARY KEY REFERENCES merged_articles(id) ON DELETE CASCADE,
			storyline_id TEXT NOT NULL REFERENCES storylines(id) ON DELETE CASCADE,
			similarity REAL NOT NULL,
			added_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_storyline_items_storyline ON storyline_items(storyline_id);
	`);
	if (!hasColumn('storylines', 'tag_locked')) {
		db.exec('ALTER TABLE storylines ADD COLUMN tag_locked INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('global_settings', 'board_layout')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN board_layout TEXT NOT NULL DEFAULT '{}'");
	}
	// Defaults to on so an existing install keeps writing exactly as before until the admin flips it.
	// Log lines say which feed they're about and link the article they're about.
	if (!hasColumn('logs', 'feed')) {
		db.exec('ALTER TABLE logs ADD COLUMN feed TEXT');
		db.exec('ALTER TABLE logs ADD COLUMN source_id TEXT');
		db.exec('ALTER TABLE logs ADD COLUMN article_id TEXT');
	}
	if (!hasColumn('global_settings', 'ai_writer_enabled')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN ai_writer_enabled INTEGER NOT NULL DEFAULT 1');
	}
	if (!hasColumn('global_settings', 'general_ai_rewrite')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN general_ai_rewrite INTEGER NOT NULL DEFAULT 1');
	}
	if (!hasColumn('global_settings', 'wire_ai_rewrite')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN wire_ai_rewrite INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('merged_articles', 'from_posts')) {
		db.exec('ALTER TABLE merged_articles ADD COLUMN from_posts INTEGER NOT NULL DEFAULT 0');
	}
	if (!hasColumn('global_settings', 'storyline_settings')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN storyline_settings TEXT NOT NULL DEFAULT '{}'");
		db.exec("ALTER TABLE global_settings ADD COLUMN widget_slots TEXT NOT NULL DEFAULT '[]'");
	}

	// Seed default categories if none exist yet. "News" sits right under "Top stories" —
	// general news sources belong here, not on "Top stories" itself, which isn't a real
	// filterable tag: it's the homepage view, now scoped to only the articles whose
	// sources opted into "Push to Top Stories?" (see sources.push_to_top_stories and
	// articles.queryFeed's isHomepage gate) rather than every ingested article.
	const catCount = db.prepare('SELECT COUNT(*) as c FROM categories').get() as { c: number };
	if (catCount.c === 0) {
		const defaults = ['Top stories', 'News', 'Local', 'World', 'Business', 'Tech', 'Culture'];
		const stmt = db.prepare(
			'INSERT INTO categories (id, name, priority_rank, is_default) VALUES (?, ?, ?, 1)'
		);
		defaults.forEach((name, i) => {
			stmt.run(`cat-${name.toLowerCase().replace(/\s+/g, '-')}`, name, i + 1);
		});
	} else {
		// Backfill for installs seeded before "News" existed.
		const hasNews = db.prepare("SELECT id FROM categories WHERE lower(name) = 'news'").get();
		if (!hasNews) {
			const maxRank = db.prepare('SELECT COALESCE(MAX(priority_rank), 0) as m FROM categories').get() as { m: number };
			db.prepare('INSERT INTO categories (id, name, priority_rank, is_default) VALUES (?, ?, ?, 1)').run(
				'cat-news',
				'News',
				maxRank.m + 1
			);
		}
	}

	// One-time seed of the installed_widgets registry from whatever the pre-registry
	// install had (upgrade path) or sensible defaults (fresh install) — see
	// widgets/registry.ts, storage/db/installedWidgets.ts. Raw SQL rather than importing
	// installedWidgets.ts here to avoid a circular import (it imports `db` from this
	// file).
	const widgetCount = db.prepare('SELECT COUNT(*) as c FROM installed_widgets').get() as { c: number };
	if (widgetCount.c === 0) {
		const settingsRow = db.prepare('SELECT * FROM global_settings WHERE id = 1').get() as any;
		const order: string[] = settingsRow
			? JSON.parse(settingsRow.widget_order ?? '["weather","stocks","poe2","bookmarks"]')
			: ['weather', 'stocks', 'poe2', 'bookmarks'];
		const displayNames: Record<string, string> = { weather: 'Weather', stocks: 'Stocks', bookmarks: 'Bookmarks', poe2: 'PoE2' };
		const codePaths: Record<string, string> = {
			weather: 'widgets/weather',
			stocks: 'widgets/stocks',
			bookmarks: 'widgets/bookmarks',
			poe2: 'widgets/poe2'
		};
		const ownedTables: Record<string, string[]> = { poe2: ['widget_poe2_watchlist', 'widget_poe2_rate_history'] };
		const enabledOf = (id: string) => (settingsRow ? !!settingsRow[`widget_${id}_enabled`] : true);
		const insertWidget = db.prepare(
			`INSERT INTO installed_widgets (id, display_name, source, code_path, enabled, priority_rank, owned_tables, installed_at)
				VALUES (?, ?, 'builtin', ?, ?, ?, ?, ?)`
		);
		const installedAt = new Date().toISOString();
		order.forEach((id, i) => {
			insertWidget.run(
				id,
				displayNames[id] ?? id,
				codePaths[id] ?? id,
				enabledOf(id) ? 1 : 0,
				i + 1,
				JSON.stringify(ownedTables[id] ?? []),
				installedAt
			);
		});
	}

	// Search became a built-in widget (issue #3). An install that uploaded it keeps its row -
	// its place in the order, on/off, and its engines table - now marked built in; anywhere
	// else gets one, switched on, at the end.
	const searchRow = db.prepare("SELECT source FROM installed_widgets WHERE id = 'searchbar'").get() as { source: string } | undefined;
	if (!searchRow) {
		const maxRank = db.prepare('SELECT COALESCE(MAX(priority_rank), 0) as m FROM installed_widgets').get() as { m: number };
		db.prepare(
			`INSERT INTO installed_widgets (id, display_name, source, code_path, enabled, priority_rank, owned_tables, installed_at)
				VALUES ('searchbar', 'Search', 'builtin', 'widgets/searchbar', 1, ?, '["widget_searchbar_engines"]', ?)`
		).run(maxRank.m + 1, new Date().toISOString());
	} else if (searchRow.source !== 'builtin') {
		db.prepare(
			"UPDATE installed_widgets SET source = 'builtin', display_name = 'Search', code_path = 'widgets/searchbar', frontend_entry = NULL, version = '2.0.0' WHERE id = 'searchbar'"
		).run();
	}

	// AI Usage (Claude / Antigravity limits in the ticker) is built in; every install gets
	// its row once, switched on, at the end of the order.
	if (!db.prepare("SELECT 1 FROM installed_widgets WHERE id = 'aiusage'").get()) {
		const maxRank = db.prepare('SELECT COALESCE(MAX(priority_rank), 0) as m FROM installed_widgets').get() as { m: number };
		db.prepare(
			`INSERT INTO installed_widgets (id, display_name, source, code_path, enabled, priority_rank, owned_tables, installed_at)
				VALUES ('aiusage', 'AI Usage', 'builtin', 'widgets/aiusage', 1, ?, '[]', ?)`
		).run(maxRank.m + 1, new Date().toISOString());
	}

	// PoE2's league cache (previously bare global_settings columns) moves into the
	// generic widget_kv store so it's prunable via the same deleteAllKv('poe2') path as
	// everything else the widget owns, rather than needing bespoke column-nulling logic
	// on uninstall. One-time copy, guarded on the widget_kv row not already existing.
	const poe2CacheRow = db.prepare('SELECT poe2_league_id, poe2_league_name, poe2_updated_at FROM global_settings WHERE id = 1').get() as
		| { poe2_league_id: string | null; poe2_league_name: string | null; poe2_updated_at: string | null }
		| undefined;
	const hasPoe2Kv = db.prepare("SELECT 1 FROM widget_kv WHERE widget_id = 'poe2' AND key = 'leagueCache'").get();
	if (poe2CacheRow?.poe2_league_id && !hasPoe2Kv) {
		db.prepare(
			`INSERT INTO widget_kv (widget_id, key, value, updated_at) VALUES ('poe2', 'leagueCache', ?, ?)`
		).run(
			JSON.stringify({
				leagueId: poe2CacheRow.poe2_league_id,
				leagueName: poe2CacheRow.poe2_league_name,
				updatedAt: poe2CacheRow.poe2_updated_at
			}),
			new Date().toISOString()
		);
	}

	// Weather's config (admin-set location/units) and cache (last-polled forecast) move off
	// their bare global_settings columns into two widget_kv entries — same "every widget
	// owns its own data" consistency as PoE2's league cache above. Old columns left in
	// place, unread.
	const weatherRow = db.prepare('SELECT * FROM global_settings WHERE id = 1').get() as any;
	const hasWeatherConfigKv = db.prepare("SELECT 1 FROM widget_kv WHERE widget_id = 'weather' AND key = 'config'").get();
	if (weatherRow?.weather_location_name && !hasWeatherConfigKv) {
		const nowIso = new Date().toISOString();
		db.prepare(`INSERT INTO widget_kv (widget_id, key, value, updated_at) VALUES ('weather', 'config', ?, ?)`).run(
			JSON.stringify({
				locationName: weatherRow.weather_location_name,
				latitude: weatherRow.weather_latitude,
				longitude: weatherRow.weather_longitude,
				unit: weatherRow.weather_unit,
				windUnit: weatherRow.weather_wind_unit,
				pressureUnit: weatherRow.weather_pressure_unit
			}),
			nowIso
		);
		db.prepare(`INSERT INTO widget_kv (widget_id, key, value, updated_at) VALUES ('weather', 'cache', ?, ?)`).run(
			JSON.stringify({
				current: weatherRow.weather_current ? JSON.parse(weatherRow.weather_current) : null,
				hourly: JSON.parse(weatherRow.weather_hourly ?? '[]'),
				daily: JSON.parse(weatherRow.weather_daily ?? '[]'),
				alerts: JSON.parse(weatherRow.weather_alerts ?? '[]'),
				updatedAt: weatherRow.weather_updated_at
			}),
			nowIso
		);
	}

	// X / Twitter (twscrape) settings + encrypted account pool + per-operation rate limits.
	if (!hasColumn('global_settings', 'twitter_media_mode')) {
		db.exec("ALTER TABLE global_settings ADD COLUMN twitter_media_mode TEXT NOT NULL DEFAULT 'proxy'");
	}
	if (!hasColumn('global_settings', 'twitter_use_vxtwitter')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN twitter_use_vxtwitter INTEGER NOT NULL DEFAULT 1');
	}
	if (!hasColumn('global_settings', 'twitter_rate_limit_reserve')) {
		db.exec('ALTER TABLE global_settings ADD COLUMN twitter_rate_limit_reserve INTEGER NOT NULL DEFAULT 2');
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS twitter_accounts (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			external_id TEXT,
			auth_token_enc TEXT NOT NULL,
			ct0_enc TEXT NOT NULL,
			cookies_json_enc TEXT,
			proxy_enc TEXT,
			pool TEXT NOT NULL DEFAULT 'all', -- all | search | view
			enabled INTEGER NOT NULL DEFAULT 1,
			status TEXT NOT NULL DEFAULT 'active', -- active | restricted | rejected | disabled
			last_error TEXT,
			last_used_at TEXT,
			total_requests INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS twitter_rate_limits (
			account_id TEXT NOT NULL REFERENCES twitter_accounts(id) ON DELETE CASCADE,
			operation TEXT NOT NULL,
			limit_max INTEGER NOT NULL,
			remaining INTEGER NOT NULL,
			reset_at INTEGER NOT NULL,
			rest_until INTEGER NOT NULL DEFAULT 0,
			relapses INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (account_id, operation)
		);
		CREATE INDEX IF NOT EXISTS idx_twitter_rate_limits_op ON twitter_rate_limits(operation, reset_at);
	`);
}
