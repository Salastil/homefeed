// X / Twitter ingestion adapter backed by twscrape (Python bridge at backend/python/twscrape_bridge.py).
//
// Runs alongside the existing Nitter adapter (never replacing it) and supports:
// - Username feeds ('user') and Username + Replies ('user_replies')
// - Hashtag / search feeds ('hashtag', e.g. #fishtanklive)
// - List feeds ('list', e.g. https://x.com/i/lists/123456789 or numeric ID)
// - Reply-context hydration for replies across all modes (via zero-quota fxtwitter/vxtwitter
//   or in-batch lookup) so reply tweets render the parent tweet & author in the card
// - Optional vxtwitter/fxtwitter sanitization/enrichment (settings.twitterUseVxtwitter)
// - Per-account, per-operation rate-limit tracking & automatic account rotation on failure

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Source, TweetMediaItem, QuotedTweet, TwitterFeedKind } from '../../storage/db/types.js';
import type { SourceAdapter, FetchedItem } from './base.js';
import { logger } from '../../storage/db/logs.js';
import { getSettings } from '../../storage/db/settings.js';
import * as twitterAccounts from '../../storage/db/twitterAccounts.js';
import { fetchTweetEnrichment } from '../fxtwitter.js';

const FETCH_LIMIT = 25;
const BRIDGE_TIMEOUT_MS = 25_000;

/** In-memory cache of @screen_name -> numeric user_id to avoid spending UserByScreenName quota on every poll. */
const userIdCache = new Map<string, string>();

interface BridgeTweet {
	id: string;
	url: string;
	publishedAt: string | null;
	text: string;
	authorName: string;
	authorHandle: string;
	avatarUrl: string | null;
	media: TweetMediaItem[];
	repostedByHandle: string | null;
	quotedTweet: (QuotedTweet & { id?: string }) | null;
	inReplyToTweetId: string | null;
	inReplyToHandle: string | null;
}

interface BridgeResponse {
	ok: boolean;
	operation?: string;
	rateLimit?: { limit: number | null; remaining: number | null; reset: number | null };
	tweets?: BridgeTweet[];
	user?: { id: string; username: string; displayname: string; profileImageUrl: string | null };
	tweet?: BridgeTweet | null;
	failureKind?: twitterAccounts.TwitterFailureKind | 'unknown';
	error?: string;
}

function resolvePythonBin(): string {
	if (process.env.TWSCRAPE_PYTHON) return process.env.TWSCRAPE_PYTHON;
	const here = path.dirname(fileURLToPath(import.meta.url));
	const candidates = [
		'/app/.venv/bin/python',
		path.resolve(here, '../../../.venv/bin/python'),
		path.resolve(here, '../../../../.venv/bin/python')
	];
	for (const c of candidates) {
		if (fs.existsSync(c)) return c;
	}
	return 'python3';
}

function resolveBridgeScript(): string {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const candidates = [
		path.resolve(here, '../../../python/twscrape_bridge.py'),
		path.resolve(here, '../../python/twscrape_bridge.py'),
		'/app/python/twscrape_bridge.py'
	];
	for (const c of candidates) {
		if (fs.existsSync(c)) return c;
	}
	return candidates[0];
}

function runBridge(payload: Record<string, unknown>): Promise<BridgeResponse> {
	return new Promise((resolve, reject) => {
		const py = resolvePythonBin();
		const script = resolveBridgeScript();
		const child = spawn(py, [script], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: { ...process.env, PYTHONUNBUFFERED: '1' }
		});

		let stdout = '';
		let stderr = '';
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill('SIGKILL');
			reject(new Error(`twscrape bridge timed out after ${Math.round(BRIDGE_TIMEOUT_MS / 1000)}s`));
		}, BRIDGE_TIMEOUT_MS);
		timer.unref();

		child.stdout.on('data', (chunk) => {
			stdout += chunk.toString('utf8');
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString('utf8');
		});
		child.on('error', (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new Error(`Failed to spawn ${py} for twscrape: ${err.message}`));
		});
		child.on('close', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const trimmed = stdout.trim();
			if (!trimmed) {
				reject(new Error(`twscrape bridge exited (${code}) with no output${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`));
				return;
			}
			try {
				resolve(JSON.parse(trimmed) as BridgeResponse);
			} catch (err) {
				reject(new Error(`Invalid JSON from twscrape bridge: ${(err as Error).message}`));
			}
		});

		child.stdin.write(JSON.stringify(payload));
		child.stdin.end();
	});
}

/**
 * Executes a single GraphQL operation with automatic account rotation:
 * picks the eligible account with the highest remaining rate-limit headroom, reserves a
 * local spend, records X's actual x-rate-limit-* response headers, and rotates to the next
 * eligible account if the request fails.
 */
async function callWithRotation(
	operation: string,
	params: Record<string, unknown>,
	preferredAccountId: string | null,
	sourceCtx: { feed: string; sourceId: string }
): Promise<BridgeResponse> {
	const reserve = getSettings().twitterRateLimitReserve;
	const tried = new Set<string>();
	let lastError = `No eligible X/Twitter account available for ${operation}`;

	while (true) {
		const pick = twitterAccounts.pickAccountForOperation(operation, {
			preferredAccountId,
			excludeAccountIds: tried,
			reserve
		});
		if (!pick.account) {
			throw new Error(pick.reason ?? lastError);
		}

		const acc = pick.account;
		tried.add(acc.id);
		twitterAccounts.reserveRequest(acc.id, operation);

		let res: BridgeResponse;
		try {
			res = await runBridge({
				operation,
				...params,
				xclidFallbackCookies: twitterAccounts.listFallbackCookies(acc.id),
				account: {
					username: acc.username,
					authToken: acc.authToken,
					ct0: acc.ct0,
					cookies: acc.cookies,
					proxy: acc.proxy
				}
			});
		} catch (err) {
			const msg = (err as Error).message;
			twitterAccounts.recordAccountFailure(acc.id, operation, 'transport', msg);
			lastError = msg;
			logger.warn('twitter', `Account @${acc.username} failed ${operation} (${msg}) — rotating`, sourceCtx);
			continue;
		}

		if (res.rateLimit) {
			twitterAccounts.recordRateLimitHeaders(acc.id, operation, res.rateLimit);
		}

		if (res.ok) {
			twitterAccounts.recordAccountSuccess(acc.id);
			return res;
		}

		const failKind: twitterAccounts.TwitterFailureKind =
			res.failureKind && res.failureKind !== 'unknown' ? res.failureKind : 'transport';
		const errMsg = res.error ?? `${operation} failed`;
		twitterAccounts.recordAccountFailure(acc.id, operation, failKind, errMsg, res.rateLimit?.reset ?? null);
		lastError = `@${acc.username}: ${errMsg}`;
		logger.warn('twitter', `Account @${acc.username} failed ${operation} (${failKind}: ${errMsg}) — rotating`, sourceCtx);

		// If a specific account was pinned, don't loop further
		if (preferredAccountId) {
			throw new Error(lastError);
		}
	}
}

export function parseTwitterTarget(source: Source): { feedKind: TwitterFeedKind; target: string } {
	const raw = (source.url ?? '').trim();
	const cfgKind = source.config?.feedKind as TwitterFeedKind | undefined;

	// List URL: https://x.com/i/lists/123456789 or numeric ID when feedKind === 'list'
	const listMatch = raw.match(/(?:x\.com|twitter\.com)\/i\/lists\/(\d+)/i);
	if (listMatch) return { feedKind: 'list', target: listMatch[1] };
	if (cfgKind === 'list') {
		const digits = raw.match(/(\d+)/)?.[1] ?? raw;
		return { feedKind: 'list', target: digits };
	}

	// Hashtag or search query
	if (cfgKind === 'hashtag' || raw.startsWith('#')) {
		return { feedKind: 'hashtag', target: raw };
	}
	const searchMatch = raw.match(/(?:x\.com|twitter\.com)\/search\?[^#]*[?&]q=([^&]+)/i);
	if (searchMatch) {
		return { feedKind: 'hashtag', target: decodeURIComponent(searchMatch[1]) };
	}

	// User profile URL or @handle
	const userMatch = raw.match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})(?:\/(with_replies))?/i);
	if (userMatch) {
		const kind: TwitterFeedKind = cfgKind ?? (userMatch[2] ? 'user_replies' : 'user');
		return { feedKind: kind, target: userMatch[1] };
	}

	const handle = raw.replace(/^@/, '').replace(/\/.*$/, '');
	return { feedKind: cfgKind ?? 'user', target: handle };
}

async function resolveUserId(
	screenName: string,
	preferredAccountId: string | null,
	sourceCtx: { feed: string; sourceId: string }
): Promise<string> {
	const key = screenName.toLowerCase();
	const cached = userIdCache.get(key);
	if (cached) return cached;

	const res = await callWithRotation('UserByScreenName', { screenName }, preferredAccountId, sourceCtx);
	const uid = res.user?.id;
	if (!uid) throw new Error(`Could not resolve X user @${screenName}`);
	userIdCache.set(key, uid);
	return uid;
}

/** Hydrates the parent tweet a reply is responding to, preferring in-batch lookup or free fxtwitter/vxtwitter. */
async function resolveRepliedToTweet(
	tweet: BridgeTweet,
	batchById: Map<string, BridgeTweet>
): Promise<QuotedTweet | null> {
	if (!tweet.inReplyToTweetId) return null;

	// 1. Check if the parent tweet is already in the same timeline batch (zero extra network calls).
	const inBatch = batchById.get(tweet.inReplyToTweetId);
	if (inBatch) {
		const firstImg = inBatch.media.find((m) => m.type === 'photo')?.url ?? inBatch.media[0]?.thumbnailUrl ?? null;
		return {
			authorName: inBatch.authorName,
			authorHandle: inBatch.authorHandle,
			text: inBatch.text,
			imageUrl: firstImg,
			link: inBatch.url
		};
	}

	// 2. Hydrate via fxtwitter/vxtwitter (zero X API rate-limit cost).
	const handle = tweet.inReplyToHandle ?? 'i';
	const enriched = await fetchTweetEnrichment(handle, tweet.inReplyToTweetId, 'twitter');
	if (enriched) {
		const resolvedHandle = enriched.authorHandle ?? tweet.inReplyToHandle ?? 'unknown';
		const firstImg = enriched.media.find((m) => m.type === 'photo')?.url ?? enriched.media[0]?.thumbnailUrl ?? null;
		return {
			authorName: enriched.authorName ?? resolvedHandle,
			authorHandle: resolvedHandle,
			text: enriched.text,
			imageUrl: firstImg,
			link: `https://x.com/${resolvedHandle}/status/${tweet.inReplyToTweetId}`
		};
	}

	// 3. Minimal fallback so reply attribution & link are still shown even if parent is deleted/protected.
	if (tweet.inReplyToHandle) {
		return {
			authorName: `@${tweet.inReplyToHandle}`,
			authorHandle: tweet.inReplyToHandle,
			text: '',
			imageUrl: null,
			link: `https://x.com/${tweet.inReplyToHandle}/status/${tweet.inReplyToTweetId}`
		};
	}

	return null;
}

export const twitterAdapter: SourceAdapter = {
	async fetch(source: Source): Promise<FetchedItem[]> {
		if (!source.url) return [];
		const ctx = { feed: source.name, sourceId: source.id };
		const preferredAccountId =
			typeof source.config?.accountId === 'string' && source.config.accountId.trim()
				? source.config.accountId.trim()
				: null;

		const { feedKind, target } = parseTwitterTarget(source);
		if (!target) {
			logger.warn('twitter', `Source "${source.name}" has no valid X/Twitter target`, ctx);
			return [];
		}

		let res: BridgeResponse;
		if (feedKind === 'hashtag') {
			res = await callWithRotation('SearchTimeline', { query: target, limit: FETCH_LIMIT, product: 'Latest' }, preferredAccountId, ctx);
		} else if (feedKind === 'list') {
			res = await callWithRotation('ListLatestTweetsTimeline', { listId: target, limit: FETCH_LIMIT }, preferredAccountId, ctx);
		} else {
			const userId = await resolveUserId(target, preferredAccountId, ctx);
			const op = feedKind === 'user_replies' ? 'UserTweetsAndReplies' : 'UserTweets';
			res = await callWithRotation(op, { userId, limit: FETCH_LIMIT }, preferredAccountId, ctx);
		}

		const rawTweets = res.tweets ?? [];
		const batchById = new Map(rawTweets.map((t) => [t.id, t]));
		const useVx = getSettings().twitterUseVxtwitter;

		const buildItem = async (tw: BridgeTweet): Promise<FetchedItem | null> => {
			if (!tw.id) return null;

			// Run optional vxtwitter/fxtwitter enrichment + reply parent hydration in parallel.
			const [enriched, repliedToTweet] = await Promise.all([
				useVx ? fetchTweetEnrichment(tw.authorHandle, tw.id, 'twitter') : Promise.resolve(null),
				resolveRepliedToTweet(tw, batchById)
			]);

			const authorName = enriched?.authorName ?? tw.authorName ?? tw.authorHandle;
			const authorHandle = enriched?.authorHandle ?? tw.authorHandle;
			const avatarUrl = enriched?.avatarUrl ?? tw.avatarUrl ?? null;
			const text = enriched?.text || tw.text || '';
			const media = enriched && enriched.media.length > 0 ? enriched.media : tw.media ?? [];
			const publishedAt = enriched?.createdTimestamp
				? new Date(enriched.createdTimestamp * 1000).toISOString()
				: (tw.publishedAt ?? new Date().toISOString());

			const quotedTweet: QuotedTweet | null = tw.quotedTweet
				? {
						authorName: tw.quotedTweet.authorName,
						authorHandle: tw.quotedTweet.authorHandle,
						text: tw.quotedTweet.text,
						imageUrl: tw.quotedTweet.imageUrl,
						link: tw.quotedTweet.link
					}
				: null;

			const permalink = tw.url || `https://x.com/${authorHandle}/status/${tw.id}`;
			const firstLine = text.split('\n')[0].trim();

			return {
				title: firstLine ? firstLine.slice(0, 140) : `Post by @${authorHandle}`,
				summary: text.slice(0, 500),
				body: text,
				images: [],
				videos: [],
				link: permalink,
				publishedAt,
				tweet: {
					id: tw.id,
					authorName,
					authorHandle,
					avatarUrl,
					media,
					repostedByHandle: tw.repostedByHandle ?? null,
					quotedTweet,
					repliedToTweet
				},
				raw: { twscrape: tw, enrichment: enriched?.raw ?? null }
			};
		};

		// Process tweets with bounded concurrency (6) so enrichment + reply hydration stays fast.
		const items: FetchedItem[] = [];
		const CONCURRENCY = 6;
		for (let i = 0; i < rawTweets.length; i += CONCURRENCY) {
			const chunk = await Promise.all(rawTweets.slice(i, i + CONCURRENCY).map(buildItem));
			for (const item of chunk) {
				if (item) items.push(item);
			}
		}

		return items;
	}
};
