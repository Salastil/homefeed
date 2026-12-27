// Encrypted storage, teapawt-compatible importer, and per-operation rate-limit
// tracker for X/Twitter (twscrape) accounts.
//
// Security model: auth_token, ct0, extra cookies, and per-account proxy URLs are
// encrypted at rest via storage/crypto.ts (AES-256-GCM, same as Telegram credentials)
// and are NEVER returned by listAccounts()/getAccountSummary(). Only
// getAccountCredentials() decrypts them, strictly for the worker/adapter when
// executing a request.
//
// Rate-limit tracking follows teapawt's model (src/types/session.rs & src/api/auth.rs):
// - X enforces 15-minute (900s) windows per account per GraphQL operation, reported via
//   x-rate-limit-limit / x-rate-limit-remaining / x-rate-limit-reset response headers.
// - Before every call we check remaining > reserve (default 2) and decrement locally so
//   an account never exceeds its window limit before reset_at.
// - Accounts are rotated by highest remaining headroom (spreading load evenly so a
//   single account isn't hammered).

import { randomUUID } from 'node:crypto';
import { db } from './index.js';
import { encrypt, decrypt } from '../crypto.js';
import type {
	TwitterAccountPoolKind,
	TwitterAccountStatus,
	TwitterAccountSummary,
	TwitterRateLimitInfo
} from './types.js';

/** X's standard rate-limit window duration in seconds (15 minutes, matching teapawt). */
export const X_RATE_LIMIT_WINDOW_SECS = 15 * 60;

/** Bare 429 (without x-rate-limit-* headers) initial cooldown & exponential cap (teapawt). */
const BARE_429_REST_SECS = 120;
const BARE_429_REST_MAX_SECS = 15 * 60;
const BARE_429_MEMORY_SECS = 5 * 60;

/** Short cooldown after a search error before rotating to another account (teapawt). */
const SEARCH_FAIL_REST_SECS = 45;

/** Operations refused to suspended/restricted accounts (twscrape RESTRICTED_QUEUES + teapawt). */
const RESTRICTED_OPERATIONS = new Set(['SearchTimeline', 'UsersByRestIds', 'ListLatestTweetsTimeline']);

/**
 * Default per-15-minute limits used before X's first x-rate-limit-limit header is observed
 * (sourced from teapawt: SEARCH_DEFAULT_LIMIT = 187, conservative 50 for profile/timeline ops).
 */
export const DEFAULT_OPERATION_LIMITS: Record<string, number> = {
	SearchTimeline: 187,
	UserTweets: 50,
	UserTweetsAndReplies: 50,
	UserByScreenName: 50,
	ListLatestTweetsTimeline: 50,
	TweetDetail: 150
};

export function defaultLimitForOp(operation: string): number {
	return DEFAULT_OPERATION_LIMITS[operation] ?? 50;
}

interface AccountRow {
	id: string;
	username: string;
	external_id: string | null;
	auth_token_enc: string;
	ct0_enc: string;
	cookies_json_enc: string | null;
	proxy_enc: string | null;
	pool: TwitterAccountPoolKind;
	enabled: number;
	status: TwitterAccountStatus;
	last_error: string | null;
	last_used_at: string | null;
	total_requests: number;
	created_at: string;
}

interface RateLimitRow {
	account_id: string;
	operation: string;
	limit_max: number;
	remaining: number;
	reset_at: number;
	rest_until: number;
	relapses: number;
	updated_at: string;
}

export interface DecryptedTwitterAccount {
	id: string;
	username: string;
	authToken: string;
	ct0: string;
	cookies: Record<string, string>;
	proxy: string | null;
	pool: TwitterAccountPoolKind;
	status: TwitterAccountStatus;
}

function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

function rateLimitsForAccount(accountId: string): TwitterRateLimitInfo[] {
	const rows = db
		.prepare('SELECT * FROM twitter_rate_limits WHERE account_id = ? ORDER BY operation ASC')
		.all(accountId) as unknown as RateLimitRow[];
	const now = nowSec();
	return rows.map((r) => {
		const expired = r.reset_at <= now;
		return {
			operation: r.operation,
			limit: r.limit_max,
			remaining: expired ? r.limit_max : r.remaining,
			resetAt: expired ? 0 : r.reset_at,
			restUntil: r.rest_until > now ? r.rest_until : 0,
			relapses: r.relapses,
			updatedAt: r.updated_at
		};
	});
}

function rowToSummary(row: AccountRow): TwitterAccountSummary {
	return {
		id: row.id,
		username: row.username,
		externalId: row.external_id,
		pool: row.pool,
		enabled: !!row.enabled,
		status: row.status,
		lastError: row.last_error,
		lastUsedAt: row.last_used_at,
		totalRequests: row.total_requests,
		hasAuthToken: !!row.auth_token_enc,
		hasCt0: !!row.ct0_enc,
		hasProxy: !!row.proxy_enc,
		rateLimits: rateLimitsForAccount(row.id),
		createdAt: row.created_at
	};
}

export function listAccounts(): TwitterAccountSummary[] {
	const rows = db
		.prepare('SELECT * FROM twitter_accounts ORDER BY created_at ASC, username ASC')
		.all() as unknown as AccountRow[];
	return rows.map(rowToSummary);
}

export function getAccountSummary(id: string): TwitterAccountSummary | null {
	const row = db.prepare('SELECT * FROM twitter_accounts WHERE id = ?').get(id) as unknown as AccountRow | undefined;
	return row ? rowToSummary(row) : null;
}

export function countEnabledAccounts(): number {
	const row = db
		.prepare("SELECT COUNT(*) as c FROM twitter_accounts WHERE enabled = 1 AND status != 'rejected' AND status != 'disabled'")
		.get() as { c: number };
	return row?.c ?? 0;
}

/** Returns decrypted cookie dicts for other enabled active accounts (used only as fallback when fetching X's public xclid key). */
export function listFallbackCookies(excludeId: string, limit = 3): Record<string, string>[] {
	const rows = db
		.prepare(
			"SELECT id FROM twitter_accounts WHERE id != ? AND enabled = 1 AND status != 'rejected' AND status != 'disabled' ORDER BY last_used_at DESC LIMIT ?"
		)
		.all(excludeId, limit) as { id: string }[];
	const out: Record<string, string>[] = [];
	for (const r of rows) {
		const creds = getAccountCredentials(r.id);
		if (creds) out.push(creds.cookies);
	}
	return out;
}

export function getAccountCredentials(id: string): DecryptedTwitterAccount | null {
	const row = db.prepare('SELECT * FROM twitter_accounts WHERE id = ?').get(id) as unknown as AccountRow | undefined;
	if (!row) return null;
	const authToken = decrypt(row.auth_token_enc);
	const ct0 = decrypt(row.ct0_enc);
	let cookies: Record<string, string> = {};
	if (row.cookies_json_enc) {
		try {
			cookies = JSON.parse(decrypt(row.cookies_json_enc)) as Record<string, string>;
		} catch {
			cookies = {};
		}
	}
	cookies.auth_token = authToken;
	cookies.ct0 = ct0;
	const proxy = row.proxy_enc ? decrypt(row.proxy_enc) : null;
	return {
		id: row.id,
		username: row.username,
		authToken,
		ct0,
		cookies,
		proxy,
		pool: row.pool,
		status: row.status
	};
}

export interface UpsertAccountInput {
	username: string;
	authToken: string;
	ct0: string;
	externalId?: string | null;
	cookies?: Record<string, string> | null;
	proxy?: string | null;
	pool?: TwitterAccountPoolKind;
	enabled?: boolean;
}

function normalizePool(raw: unknown, fallback: TwitterAccountPoolKind = 'all'): TwitterAccountPoolKind {
	if (raw === 'search' || raw === 'search-pass') return 'search';
	if (raw === 'view') return 'view';
	if (raw === 'all') return 'all';
	return fallback;
}

export function upsertAccount(input: UpsertAccountInput): { account: TwitterAccountSummary; created: boolean } {
	const username = input.username.trim().replace(/^@/, '');
	const authToken = input.authToken.trim();
	const ct0 = input.ct0.trim();
	if (!username) throw new Error('Account username is required');
	if (!authToken || !ct0) throw new Error('Both auth_token and ct0 cookies are required');

	const pool = normalizePool(input.pool, 'all');
	const enabled = input.enabled === undefined ? 1 : input.enabled ? 1 : 0;
	const authTokenEnc = encrypt(authToken);
	const ct0Enc = encrypt(ct0);
	const cookiesJsonEnc = input.cookies && Object.keys(input.cookies).length > 0 ? encrypt(JSON.stringify(input.cookies)) : null;
	const proxyEnc = input.proxy?.trim() ? encrypt(input.proxy.trim()) : null;

	const existing = db
		.prepare('SELECT id FROM twitter_accounts WHERE LOWER(username) = LOWER(?)')
		.get(username) as { id: string } | undefined;

	if (existing) {
		db.prepare(
			`UPDATE twitter_accounts
			 SET username = ?, external_id = COALESCE(?, external_id),
			     auth_token_enc = ?, ct0_enc = ?,
			     cookies_json_enc = COALESCE(?, cookies_json_enc),
			     proxy_enc = COALESCE(?, proxy_enc),
			     pool = ?, enabled = ?, status = 'active', last_error = NULL
			 WHERE id = ?`
		).run(username, input.externalId ?? null, authTokenEnc, ct0Enc, cookiesJsonEnc, proxyEnc, pool, enabled, existing.id);
		return { account: getAccountSummary(existing.id)!, created: false };
	}

	const id = randomUUID();
	const createdAt = new Date().toISOString();
	db.prepare(
		`INSERT INTO twitter_accounts (
			id, username, external_id, auth_token_enc, ct0_enc, cookies_json_enc, proxy_enc,
			pool, enabled, status, last_error, last_used_at, total_requests, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, 0, ?)`
	).run(id, username, input.externalId ?? null, authTokenEnc, ct0Enc, cookiesJsonEnc, proxyEnc, pool, enabled, createdAt);

	return { account: getAccountSummary(id)!, created: true };
}

export function updateAccount(
	id: string,
	patch: {
		pool?: TwitterAccountPoolKind;
		enabled?: boolean;
		status?: TwitterAccountStatus;
		authToken?: string;
		ct0?: string;
		proxy?: string | null;
	}
): TwitterAccountSummary | null {
	const existing = db.prepare('SELECT * FROM twitter_accounts WHERE id = ?').get(id) as unknown as AccountRow | undefined;
	if (!existing) return null;

	const pool = patch.pool !== undefined ? normalizePool(patch.pool, existing.pool) : existing.pool;
	const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
	const status = patch.status ?? existing.status;
	const authTokenEnc = patch.authToken?.trim() ? encrypt(patch.authToken.trim()) : existing.auth_token_enc;
	const ct0Enc = patch.ct0?.trim() ? encrypt(patch.ct0.trim()) : existing.ct0_enc;
	const proxyEnc = patch.proxy === undefined ? existing.proxy_enc : patch.proxy?.trim() ? encrypt(patch.proxy.trim()) : null;
	const lastError = patch.status === 'active' ? null : existing.last_error;

	db.prepare(
		`UPDATE twitter_accounts
		 SET pool = ?, enabled = ?, status = ?, auth_token_enc = ?, ct0_enc = ?, proxy_enc = ?, last_error = ?
		 WHERE id = ?`
	).run(pool, enabled, status, authTokenEnc, ct0Enc, proxyEnc, lastError, id);

	return getAccountSummary(id);
}

export function deleteAccount(id: string): boolean {
	const res = db.prepare('DELETE FROM twitter_accounts WHERE id = ?').run(id);
	return res.changes > 0;
}

/** Clears cooldowns/rest locks and reinstates a restricted/rejected account to active. */
export function resetAccountState(id: string): TwitterAccountSummary | null {
	const existing = db.prepare('SELECT id FROM twitter_accounts WHERE id = ?').get(id) as { id: string } | undefined;
	if (!existing) return null;
	db.prepare("UPDATE twitter_accounts SET status = 'active', last_error = NULL WHERE id = ?").run(id);
	db.prepare('UPDATE twitter_rate_limits SET rest_until = 0, relapses = 0 WHERE account_id = ?').run(id);
	return getAccountSummary(id);
}

// ---------- teapawt sessions.jsonl / cookie importer ----------

export interface ImportResult {
	imported: number;
	updated: number;
	skipped: number;
	invalid: number;
	errors: string[];
}

function parseCookieHeader(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of raw.split(';')) {
		const idx = part.indexOf('=');
		if (idx <= 0) continue;
		const k = part.slice(0, idx).trim();
		const v = part.slice(idx + 1).trim();
		if (k && v) out[k] = v;
	}
	return out;
}

function normalizeOpName(apiKey: string): string {
	const trimmed = apiKey.replace(/\/+$/, '');
	const slash = trimmed.lastIndexOf('/');
	return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Imports accounts from teapawt's sessions.jsonl (one JSON object per line), a JSON array
 * of session objects, or plain cookie lines (`username:auth_token=...; ct0=...`).
 *
 * When `poolOverride` is omitted/auto, teapawt's `pool` field is respected:
 *   "search" / "search-pass" -> 'search', "view" -> 'view', "" -> 'all'.
 */
export function importAccountsFromText(
	rawText: string,
	poolOverride?: TwitterAccountPoolKind | 'auto'
): ImportResult {
	const result: ImportResult = { imported: 0, updated: 0, skipped: 0, invalid: 0, errors: [] };
	const trimmed = rawText.trim();
	if (!trimmed) return result;

	// Build a list of entries to process (supports JSON array OR JSONL OR cookie lines).
	const items: unknown[] = [];
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed)) items.push(...parsed);
			else {
				result.invalid++;
				result.errors.push('JSON input was not an array');
				return result;
			}
		} catch (err) {
			result.invalid++;
			result.errors.push(`Invalid JSON array: ${(err as Error).message}`);
			return result;
		}
	} else {
		for (const rawLine of trimmed.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith('#')) continue;
			if (line.startsWith('{')) {
				try {
					items.push(JSON.parse(line));
				} catch {
					result.invalid++;
					if (result.errors.length < 5) result.errors.push(`Malformed JSON line: ${line.slice(0, 60)}`);
				}
			} else {
				items.push(line);
			}
		}
	}

	const now = nowSec();
	let anonIndex = 1;

	for (const entry of items) {
		try {
			if (typeof entry === 'string') {
				// Cookie string format: optional `username:auth_token=...; ct0=...` or `auth_token=...; ct0=...`
				let username = '';
				let cookieStr = entry;
				const colonIdx = entry.indexOf(':');
				if (colonIdx > 0 && !entry.slice(0, colonIdx).includes('=')) {
					username = entry.slice(0, colonIdx).trim();
					cookieStr = entry.slice(colonIdx + 1).trim();
				}
				const cookies = parseCookieHeader(cookieStr);
				if (!cookies.auth_token || !cookies.ct0) {
					result.invalid++;
					continue;
				}
				if (!username) username = `account_${anonIndex++}`;
				const pool = poolOverride && poolOverride !== 'auto' ? poolOverride : 'all';
				const { created } = upsertAccount({ username, authToken: cookies.auth_token, ct0: cookies.ct0, cookies, pool });
				if (created) result.imported++;
				else result.updated++;
				continue;
			}

			if (!entry || typeof entry !== 'object') {
				result.invalid++;
				continue;
			}

			const obj = entry as Record<string, unknown>;
			// Support teapawt Session shape + generic cookie JSON objects
			const rawAuth = typeof obj.auth_token === 'string' ? obj.auth_token.trim() : '';
			const rawCt0 = typeof obj.ct0 === 'string' ? obj.ct0.trim() : '';
			const extraCookies: Record<string, string> = {};
			if (typeof obj.cookies === 'string') {
				Object.assign(extraCookies, parseCookieHeader(obj.cookies));
			} else if (obj.cookies && typeof obj.cookies === 'object') {
				for (const [k, v] of Object.entries(obj.cookies as Record<string, unknown>)) {
					if (typeof v === 'string') extraCookies[k] = v;
				}
			}
			const authToken = rawAuth || extraCookies.auth_token || '';
			const ct0 = rawCt0 || extraCookies.ct0 || '';

			if (!authToken || !ct0) {
				// teapawt OAuth-only or ct0-missing session — skip as unusable for twscrape cookie auth
				result.skipped++;
				continue;
			}

			const extId = obj.id !== undefined && obj.id !== null && String(obj.id) !== '0' ? String(obj.id) : null;
			const rawUsername = typeof obj.username === 'string' ? obj.username.trim().replace(/^@/, '') : '';
			const username = rawUsername || (extId ? `x_${extId}` : `account_${anonIndex++}`);

			const pool: TwitterAccountPoolKind =
				poolOverride && poolOverride !== 'auto'
					? poolOverride
					: normalizePool(obj.pool, 'all');

			const proxy = typeof obj.proxy === 'string' && obj.proxy.trim() ? obj.proxy.trim() : null;

			const { account, created } = upsertAccount({
				username,
				externalId: extId,
				authToken,
				ct0,
				cookies: Object.keys(extraCookies).length > 0 ? extraCookies : null,
				proxy,
				pool
			});

			// Carry over any still-active rate-limit windows from teapawt's `apis` map so we
			// never exceed an account's active window right after importing.
			if (obj.apis && typeof obj.apis === 'object') {
				for (const [apiKey, rawLimit] of Object.entries(obj.apis as Record<string, unknown>)) {
					if (!rawLimit || typeof rawLimit !== 'object') continue;
					const rl = rawLimit as { limit?: unknown; remaining?: unknown; reset?: unknown };
					const reset = Number(rl.reset ?? 0);
					const limit = Number(rl.limit ?? 0);
					const remaining = Number(rl.remaining ?? 0);
					if (reset > now && limit > 0) {
						recordRateLimitHeaders(account.id, normalizeOpName(apiKey), { limit, remaining, reset });
					}
				}
			}

			if (created) result.imported++;
			else result.updated++;
		} catch (err) {
			result.invalid++;
			if (result.errors.length < 5) result.errors.push((err as Error).message);
		}
	}

	return result;
}

// ---------- Rate-limit metering & headroom-based rotation ----------

export interface PickAccountOptions {
	/** Optional pinned account ID (from source.config.accountId). */
	preferredAccountId?: string | null;
	/** Accounts already tried and failed during this poll attempt. */
	excludeAccountIds?: Set<string>;
	/** Safety reserve: stop using an account when remaining <= reserve before reset_at. */
	reserve?: number;
}

export interface PickAccountResult {
	account: DecryptedTwitterAccount | null;
	/** Earliest Unix timestamp when an eligible account will become available again, if none available now. */
	nextAvailableAt: number | null;
	reason: string | null;
}

function isPoolEligible(pool: TwitterAccountPoolKind, operation: string): boolean {
	const isSearch = operation === 'SearchTimeline';
	if (pool === 'all') return true;
	if (isSearch) return pool === 'search';
	// Match teapawt: accounts explicitly dedicated to 'search' are kept off profile/view traffic.
	return pool === 'view';
}

export function pickAccountForOperation(operation: string, opts: PickAccountOptions = {}): PickAccountResult {
	const now = nowSec();
	const reserve = Math.max(0, opts.reserve ?? 2);
	const exclude = opts.excludeAccountIds ?? new Set<string>();

	const rows = db
		.prepare('SELECT * FROM twitter_accounts WHERE enabled = 1')
		.all() as unknown as AccountRow[];

	if (rows.length === 0) {
		return { account: null, nextAvailableAt: null, reason: 'No enabled X/Twitter accounts configured' };
	}

	const limitRows = db
		.prepare('SELECT * FROM twitter_rate_limits WHERE operation = ?')
		.all(operation) as unknown as RateLimitRow[];
	const limitsByAccount = new Map(limitRows.map((r) => [r.account_id, r]));

	interface Candidate {
		row: AccountRow;
		headroom: number;
		lastUsedMs: number;
	}

	const candidates: Candidate[] = [];
	let earliestWait: number | null = null;
	const trackWait = (ts: number) => {
		if (ts > now && (earliestWait === null || ts < earliestWait)) earliestWait = ts;
	};

	const poolRows = opts.preferredAccountId
		? rows.filter((r) => r.id === opts.preferredAccountId)
		: rows;

	if (opts.preferredAccountId && poolRows.length === 0) {
		return { account: null, nextAvailableAt: null, reason: 'Pinned X/Twitter account is disabled or missing' };
	}

	for (const row of poolRows) {
		if (exclude.has(row.id)) continue;
		if (row.status === 'rejected' || row.status === 'disabled') continue;
		if (row.status === 'restricted' && RESTRICTED_OPERATIONS.has(operation)) continue;
		if (!opts.preferredAccountId && !isPoolEligible(row.pool, operation)) continue;

		const rl = limitsByAccount.get(row.id);
		if (rl) {
			if (rl.rest_until > now) {
				trackWait(rl.rest_until);
				continue;
			}
			if (rl.reset_at > now) {
				if (rl.remaining <= reserve) {
					trackWait(rl.reset_at);
					continue;
				}
				candidates.push({
					row,
					headroom: rl.remaining,
					lastUsedMs: row.last_used_at ? Date.parse(row.last_used_at) : 0
				});
				continue;
			}
		}

		// Fresh or expired window — full default headroom available
		candidates.push({
			row,
			headroom: defaultLimitForOp(operation),
			lastUsedMs: row.last_used_at ? Date.parse(row.last_used_at) : 0
		});
	}

	if (candidates.length === 0) {
		const waitStr = earliestWait ? ` (next reset in ${Math.max(1, Math.ceil((earliestWait - now) / 60))}m)` : '';
		return {
			account: null,
			nextAvailableAt: earliestWait,
			reason: `No eligible X/Twitter account available for ${operation}${waitStr}`
		};
	}

	// Pick the account with the most remaining headroom (tie-break by least-recently used)
	candidates.sort((a, b) => b.headroom - a.headroom || a.lastUsedMs - b.lastUsedMs);
	const chosen = getAccountCredentials(candidates[0].row.id);
	return { account: chosen, nextAvailableAt: null, reason: null };
}

/** Pre-call local spend (mirrors teapawt's try_spend) so concurrent/rapid calls never overshoot. */
export function reserveRequest(accountId: string, operation: string): void {
	const now = nowSec();
	const nowIso = new Date().toISOString();
	const existing = db
		.prepare('SELECT * FROM twitter_rate_limits WHERE account_id = ? AND operation = ?')
		.get(accountId, operation) as unknown as RateLimitRow | undefined;

	if (!existing || existing.reset_at <= now) {
		const limit = existing?.limit_max ?? defaultLimitForOp(operation);
		db.prepare(
			`INSERT INTO twitter_rate_limits (account_id, operation, limit_max, remaining, reset_at, rest_until, relapses, updated_at)
			 VALUES (?, ?, ?, ?, ?, 0, 0, ?)
			 ON CONFLICT(account_id, operation) DO UPDATE SET
			   limit_max = excluded.limit_max,
			   remaining = excluded.remaining,
			   reset_at = excluded.reset_at,
			   updated_at = excluded.updated_at`
		).run(accountId, operation, limit, Math.max(0, limit - 1), now + X_RATE_LIMIT_WINDOW_SECS, nowIso);
	} else {
		db.prepare(
			'UPDATE twitter_rate_limits SET remaining = MAX(0, remaining - 1), updated_at = ? WHERE account_id = ? AND operation = ?'
		).run(nowIso, accountId, operation);
	}

	db.prepare('UPDATE twitter_accounts SET last_used_at = ?, total_requests = total_requests + 1 WHERE id = ?').run(
		nowIso,
		accountId
	);
}

/** Updates the exact window from X's x-rate-limit-* response headers. */
export function recordRateLimitHeaders(
	accountId: string,
	operation: string,
	headers: { limit?: number | null; remaining?: number | null; reset?: number | null }
): void {
	const limit = headers.limit && headers.limit > 0 ? headers.limit : null;
	const remaining = headers.remaining !== undefined && headers.remaining !== null && headers.remaining >= 0 ? headers.remaining : null;
	const reset = headers.reset && headers.reset > 0 ? headers.reset : null;
	if (limit === null && remaining === null && reset === null) return;

	const now = nowSec();
	const nowIso = new Date().toISOString();
	const existing = db
		.prepare('SELECT * FROM twitter_rate_limits WHERE account_id = ? AND operation = ?')
		.get(accountId, operation) as unknown as RateLimitRow | undefined;

	const finalLimit = limit ?? existing?.limit_max ?? defaultLimitForOp(operation);
	const finalRemaining = remaining ?? existing?.remaining ?? finalLimit;
	const finalReset = reset ?? existing?.reset_at ?? now + X_RATE_LIMIT_WINDOW_SECS;

	db.prepare(
		`INSERT INTO twitter_rate_limits (account_id, operation, limit_max, remaining, reset_at, rest_until, relapses, updated_at)
		 VALUES (?, ?, ?, ?, ?, 0, 0, ?)
		 ON CONFLICT(account_id, operation) DO UPDATE SET
		   limit_max = excluded.limit_max,
		   remaining = excluded.remaining,
		   reset_at = excluded.reset_at,
		   updated_at = excluded.updated_at`
	).run(accountId, operation, finalLimit, finalRemaining, finalReset, nowIso);
}

export type TwitterFailureKind =
	| 'rate_limit'
	| 'bare_429'
	| 'auth_rejected'
	| 'suspended'
	| 'search_error'
	| 'transport';

/** Records an error/cooldown against an account so rotation skips it appropriately. */
export function recordAccountFailure(
	accountId: string,
	operation: string,
	kind: TwitterFailureKind,
	message: string,
	resetAt?: number | null
): void {
	const now = nowSec();
	const nowIso = new Date().toISOString();

	if (kind === 'auth_rejected') {
		db.prepare("UPDATE twitter_accounts SET status = 'rejected', last_error = ? WHERE id = ?").run(message, accountId);
		return;
	}

	if (kind === 'suspended') {
		db.prepare("UPDATE twitter_accounts SET status = 'restricted', last_error = ? WHERE id = ?").run(message, accountId);
		return;
	}

	db.prepare('UPDATE twitter_accounts SET last_error = ? WHERE id = ?').run(message, accountId);

	const existing = db
		.prepare('SELECT * FROM twitter_rate_limits WHERE account_id = ? AND operation = ?')
		.get(accountId, operation) as unknown as RateLimitRow | undefined;
	const limit = existing?.limit_max ?? defaultLimitForOp(operation);

	if (kind === 'rate_limit') {
		const targetReset = resetAt && resetAt > now ? resetAt : now + X_RATE_LIMIT_WINDOW_SECS;
		db.prepare(
			`INSERT INTO twitter_rate_limits (account_id, operation, limit_max, remaining, reset_at, rest_until, relapses, updated_at)
			 VALUES (?, ?, ?, 0, ?, 0, 0, ?)
			 ON CONFLICT(account_id, operation) DO UPDATE SET
			   remaining = 0, reset_at = excluded.reset_at, updated_at = excluded.updated_at`
		).run(accountId, operation, limit, targetReset, nowIso);
		return;
	}

	if (kind === 'bare_429') {
		// teapawt exponential rest: 120s, doubling on relapses within 5 min, capped at 15 min
		const remembered = existing && existing.rest_until + BARE_429_MEMORY_SECS > now;
		const relapses = remembered ? (existing?.relapses ?? 0) + 1 : 0;
		const restSecs = Math.min(BARE_429_REST_MAX_SECS, BARE_429_REST_SECS * (1 << Math.min(relapses, 8)));
		const restUntil = now + restSecs;
		db.prepare(
			`INSERT INTO twitter_rate_limits (account_id, operation, limit_max, remaining, reset_at, rest_until, relapses, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(account_id, operation) DO UPDATE SET
			   rest_until = excluded.rest_until, relapses = excluded.relapses, updated_at = excluded.updated_at`
		).run(accountId, operation, limit, existing?.remaining ?? limit, existing?.reset_at ?? now + X_RATE_LIMIT_WINDOW_SECS, restUntil, relapses, nowIso);
		return;
	}

	// search_error or transport: brief rest so the next account takes over
	const restSecs = kind === 'search_error' ? SEARCH_FAIL_REST_SECS : 60;
	const restUntil = now + restSecs;
	db.prepare(
		`INSERT INTO twitter_rate_limits (account_id, operation, limit_max, remaining, reset_at, rest_until, relapses, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, 0, ?)
		 ON CONFLICT(account_id, operation) DO UPDATE SET
		   rest_until = MAX(rest_until, excluded.rest_until), updated_at = excluded.updated_at`
	).run(accountId, operation, limit, existing?.remaining ?? limit, existing?.reset_at ?? now + X_RATE_LIMIT_WINDOW_SECS, restUntil, nowIso);
}

/** Clears last_error on a successful call. */
export function recordAccountSuccess(accountId: string): void {
	db.prepare('UPDATE twitter_accounts SET last_error = NULL WHERE id = ?').run(accountId);
}
