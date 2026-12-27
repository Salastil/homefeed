import * as sourcesDb from '../storage/db/sources.js';
import * as contentItemsDb from '../storage/db/contentItems.js';
import { logger } from '../storage/db/logs.js';
import { rssAdapter } from './adapters/rss.js';
import { telegramAdapter } from './adapters/telegram.js';
import { TelegramUnavailableError } from '../telegram/client.js';
import { withTimeout } from '../util/withTimeout.js';
import { apiAdapter } from './adapters/api.js';
import { youtubeAdapter } from './adapters/youtube.js';
import { nitterAdapter } from './adapters/nitter.js';
import { twitterAdapter } from './adapters/twitter.js';
import { toContentItem, type SourceAdapter, type FetchedItem } from './adapters/base.js';
import { fetchFullArticle } from './articleFetcher.js';
import type { Source } from '../storage/db/types.js';

const adapters: Record<Source['type'], SourceAdapter> = {
	rss: rssAdapter,
	telegram: telegramAdapter,
	api: apiAdapter,
	youtube: youtubeAdapter,
	nitter: nitterAdapter,
	twitter: twitterAdapter
};

// Which source types point at a real webpage worth following for the full article,
// as opposed to Telegram where the message itself *is* the content.
const FOLLOWS_LINK_FOR_FULL_ARTICLE: Source['type'][] = ['rss', 'api'];

// Not every adapter bounds its own network call: rss/api/telegram had no timeout at all
// (only nitter, youtube and articleFetcher did), and the Telegram one rides a long-lived
// MTProto connection whose calls simply never return if that connection is half-dead —
// TCP up, no reply. Since pollDueSources walks sources sequentially, one such call takes
// down ingestion entirely: every source behind it is never reached, the tick's promise
// never settles, and scheduler.ts's overlap guard then skips every later tick forever.
// That is exactly how polling stopped dead after "NBC10" and stayed dead for two days
// without logging a thing. A try/catch cannot help here — a hang never rejects.
const SOURCE_FETCH_TIMEOUT_MS = 30_000;

export async function pollDueSources(): Promise<number> {
	const due = sourcesDb.sourcesDueForPoll();
	let ingested = 0;
	// Set by the first Telegram source to fail because the whole link is down. Every other
	// Telegram source would fail identically, so they're skipped (and marked with the same
	// error) rather than each logging its own line — 13 identical errors per tick buried the
	// one fact that mattered, and each used to cost a 30s timeout besides.
	let telegramDown: string | null = null;
	let skippedTelegram = 0;
	for (const source of due) {
		if (source.type === 'telegram' && telegramDown) {
			sourcesDb.markPolled(source.id, telegramDown);
			skippedTelegram++;
			continue;
		}
		ingested += await pollOne(source, (reason) => {
			telegramDown = reason;
		});
	}
	if (skippedTelegram > 0) {
		logger.warn('poller', `Skipped ${skippedTelegram} more Telegram source(s) this tick — ${telegramDown}`);
	}
	return ingested;
}

/** Polls a single source immediately, bypassing its schedule — used right after a source is created. */
export async function pollSourceNow(source: Source): Promise<number> {
	return pollOne(source);
}

async function pollOne(source: Source, onTelegramDown?: (reason: string) => void): Promise<number> {
	const adapter = adapters[source.type];
	let ingested = 0;
	try {
		const timeoutMs = source.type === 'twitter' ? 60_000 : SOURCE_FETCH_TIMEOUT_MS;
		const fetched = await withTimeout(
			adapter.fetch(source),
			timeoutMs,
			`${source.type} fetch for "${source.name}"`
		);
		for (const item of fetched) {
			if (contentItemsDb.existsByLink(item.link)) continue;

			const finalItem = FOLLOWS_LINK_FOR_FULL_ARTICLE.includes(source.type) ? await withFullArticle(item, source) : item;

			contentItemsDb.insertContentItem(toContentItem(source, finalItem));
			ingested++;
		}
		sourcesDb.markPolled(source.id, null);
		logger.info('poller', `Polled "${source.name}" (${source.type}) — ${ingested} new item(s)`, { feed: source.name, sourceId: source.id });
	} catch (err) {
		const message = (err as Error).message;
		logger.error('poller', `Source "${source.name}" failed: ${message}`, { feed: source.name, sourceId: source.id });
		sourcesDb.markPolled(source.id, message);
		if (err instanceof TelegramUnavailableError) onTelegramDown?.(message);
	}
	return ingested;
}

/**
 * Follows the item's link and replaces the feed's own title/summary/body/images with
 * the actual extracted article, per the "capture the real article, not the RSS teaser"
 * requirement. Falls back to the feed's own fields untouched if extraction fails.
 */
async function withFullArticle(item: FetchedItem, source: Source): Promise<FetchedItem> {
	const ctx = { feed: source.name, sourceId: source.id };
	const full = await fetchFullArticle(item.link);
	if (!full) {
		logger.warn('poller', `Using feed summary for "${item.title}" (full article capture failed)`, ctx);
		return item;
	}

	logger.info('poller', `Captured full article for "${full.title || item.title}"`, ctx);
	return {
		...item,
		title: full.title || item.title,
		summary: full.summary || item.summary,
		body: full.body || item.body,
		images: full.images.length > 0 ? full.images : item.images,
		videos: full.videos.length > 0 ? full.videos : item.videos
	};
}
