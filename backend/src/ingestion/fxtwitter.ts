// Shared tweet enrichment helper supporting both fxtwitter (api.fxtwitter.com) and
// vxtwitter (api.vxtwitter.com) JSON response shapes. Used by the twscrape Twitter
// adapter (optional clean enrichment + zero-quota parent-reply hydration) and reusable
// anywhere else that needs sanitized tweet metadata.

import type { TweetMediaItem } from '../storage/db/types.js';
import { getSettings } from '../storage/db/settings.js';
import { logger } from '../storage/db/logs.js';

const MAX_TWEET_MEDIA = 4;
const USER_AGENT = 'Mozilla/5.0 (compatible; HomefeedBot/1.0; self-hosted RSS reader)';
const FETCH_TIMEOUT_MS = 10_000;

export interface EnrichedTweet {
	text: string;
	createdTimestamp: number | null;
	authorName: string | null;
	authorHandle: string | null;
	avatarUrl: string | null;
	media: TweetMediaItem[];
	raw: unknown;
}

interface FxTweetMedia {
	type?: string;
	url?: string;
	thumbnail_url?: string;
	width?: number;
	height?: number;
}

interface FxTweetPayload {
	text?: string;
	created_timestamp?: number;
	author?: { name?: string; screen_name?: string; avatar_url?: string };
	media?: { all?: FxTweetMedia[]; photos?: FxTweetMedia[] };
}

interface VxMediaExtended {
	type?: string;
	url?: string;
	thumbnail_url?: string;
	size?: { width?: number; height?: number };
}

interface VxTweetPayload {
	text?: string;
	date_epoch?: number;
	user_name?: string;
	user_screen_name?: string;
	user_profile_image_url?: string;
	media_extended?: VxMediaExtended[];
	mediaURLs?: string[];
}

function normalizeFxMedia(fx: FxTweetPayload): TweetMediaItem[] {
	const items = fx.media?.all ?? fx.media?.photos ?? [];
	return items
		.slice(0, MAX_TWEET_MEDIA)
		.map((m): TweetMediaItem => ({
			type: m.type === 'video' || m.type === 'gif' ? m.type : 'photo',
			url: m.url ?? '',
			thumbnailUrl: m.thumbnail_url ?? null,
			width: m.width ?? null,
			height: m.height ?? null
		}))
		.filter((m) => !!m.url);
}

function normalizeVxMedia(vx: VxTweetPayload): TweetMediaItem[] {
	if (Array.isArray(vx.media_extended) && vx.media_extended.length > 0) {
		return vx.media_extended
			.slice(0, MAX_TWEET_MEDIA)
			.map((m): TweetMediaItem => ({
				type: m.type === 'video' ? 'video' : m.type === 'gif' ? 'gif' : 'photo',
				url: m.url ?? '',
				thumbnailUrl: m.thumbnail_url ?? null,
				width: m.size?.width ?? null,
				height: m.size?.height ?? null
			}))
			.filter((m) => !!m.url);
	}
	if (Array.isArray(vx.mediaURLs) && vx.mediaURLs.length > 0) {
		return vx.mediaURLs
			.slice(0, MAX_TWEET_MEDIA)
			.map((url): TweetMediaItem => ({
				type: /\.mp4(\?|$)/i.test(url) ? 'video' : 'photo',
				url,
				thumbnailUrl: null,
				width: null,
				height: null
			}))
			.filter((m) => !!m.url);
	}
	return [];
}

/**
 * Fetches clean tweet text, author info, and media from the admin-configured
 * `fxtwitterBaseUrl` (supports both api.fxtwitter.com and api.vxtwitter.com).
 */
export async function fetchTweetEnrichment(
	handle: string,
	tweetId: string,
	logSource = 'twitter'
): Promise<EnrichedTweet | null> {
	const baseUrl = getSettings().fxtwitterBaseUrl.replace(/\/+$/, '');
	const safeHandle = (handle || 'i').replace(/^@/, '');
	try {
		const res = await fetch(`${baseUrl}/${encodeURIComponent(safeHandle)}/status/${encodeURIComponent(tweetId)}`, {
			headers: { 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
		});
		if (!res.ok) return null;
		const json = (await res.json()) as { tweet?: FxTweetPayload } & VxTweetPayload;

		// fxtwitter shape: { code: 200, tweet: { ... } }
		if (json && typeof json === 'object' && json.tweet) {
			const fx = json.tweet;
			return {
				text: fx.text ?? '',
				createdTimestamp: fx.created_timestamp ?? null,
				authorName: fx.author?.name ?? null,
				authorHandle: fx.author?.screen_name ?? null,
				avatarUrl: fx.author?.avatar_url ?? null,
				media: normalizeFxMedia(fx),
				raw: json
			};
		}

		// vxtwitter shape: top-level { text, user_name, user_screen_name, media_extended, ... }
		if (json && typeof json === 'object' && (typeof json.text === 'string' || typeof json.user_screen_name === 'string')) {
			return {
				text: json.text ?? '',
				createdTimestamp: json.date_epoch ?? null,
				authorName: json.user_name ?? null,
				authorHandle: json.user_screen_name ?? null,
				avatarUrl: json.user_profile_image_url ?? null,
				media: normalizeVxMedia(json),
				raw: json
			};
		}

		return null;
	} catch (err) {
		logger.warn(logSource, `vxtwitter/fxtwitter enrichment failed for tweet ${tweetId}: ${(err as Error).message}`);
		return null;
	}
}
