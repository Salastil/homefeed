// Singleton GramJS client + login state machine. Unlike every other adapter (rss/
// nitter/youtube — all stateless per-call HTTP fetches), Telegram needs one long-lived
// authenticated MTProto connection reused across every poll — this module owns that
// connection and the interactive phone/code/2FA login flow that produces it, consumed
// by three call sites: the adapter (getClient/fetchChannelMessages), the admin login
// routes (startLogin/verifyCode/verifyPassword/logout/getStatus), and startup
// (initFromSavedSession).

import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { computeCheck } from 'telegram/Password.js';
import * as credentials from './credentials.js';
import { logger } from '../storage/db/logs.js';
import { withTimeout } from '../util/withTimeout.js';

interface PendingLogin {
	client: TelegramClient;
	phoneNumber: string;
	phoneCodeHash: string;
	phase: 'code-sent' | 'password-needed';
}

/**
 * What the link to Telegram is doing right now. Deliberately NOT derived from `client !== null`:
 * that was the old definition of "connected", and it stayed true forever after gramJS silently
 * gave up reconnecting (2026-12-09: the socket dropped, gramJS burned its 5 retries on
 * black-holed connects, then left a dead client in place while the admin panel kept saying
 * "Connected" and all 13 channel polls hung until the 30s poller timeout).
 *
 * - logged-out:   no saved session; nothing to maintain.
 * - connected:    live link, requests flowing.
 * - reconnecting: a saved session exists but the link is down; the watchdog is rebuilding it.
 * - unauthorized: Telegram rejected the saved session (revoked / expired / account banned).
 *                 Retrying is pointless; a person has to log in again.
 */
export type TelegramLinkState = 'logged-out' | 'connected' | 'reconnecting' | 'unauthorized';

/**
 * Thrown whenever a call needs the live Telegram link and it isn't up. A distinct class so the
 * poller can tell "the whole connection is down" apart from "this one channel is broken" and
 * report it once instead of as one identical failure per source.
 */
export class TelegramUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TelegramUnavailableError';
	}
}

// A single request that takes longer than this on a healthy link is not "slow", it's hung.
const REQUEST_TIMEOUT_MS = 25_000;
// connect() can sit in a black-holed TCP SYN for ~127s before the OS gives up; don't wait that long.
const CONNECT_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 15_000;
const TEARDOWN_TIMEOUT_MS = 10_000;
const WATCHDOG_INTERVAL_MS = 30_000;
// Transport-level failures in a row (across all channels) before the link is declared dead and rebuilt.
const FAILURES_BEFORE_RECONNECT = 3;
// gramJS reconnects on its own within a second or two of a normal blip; only step in if it hasn't.
const WATCHDOG_TICKS_BEFORE_REPLACE = 2;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;

// Telegram error codes meaning the saved session itself is no longer valid (as opposed to the network being down).
const FATAL_AUTH_ERRORS = new Set([
	'AUTH_KEY_UNREGISTERED',
	'AUTH_KEY_INVALID',
	'AUTH_KEY_DUPLICATED',
	'SESSION_REVOKED',
	'SESSION_EXPIRED',
	'USER_DEACTIVATED',
	'USER_DEACTIVATED_BAN'
]);

let client: TelegramClient | null = null;
let connectedPhone: string | null = null;
let pendingLogin: PendingLogin | null = null;

let linkState: TelegramLinkState = 'logged-out';
let sessionSaved = false;
let lastError: string | null = null;
let downSince: number | null = null;
let lastSuccessAt: number | null = null;
let consecutiveFailures = 0;
let reconnectAttempts = 0;
let nextReconnectAt = 0;
let deadTicks = 0;
let reconnectInFlight: Promise<void> | null = null;
/** Bumped by login/logout so a reconnect that was already running can tell its result is stale and drop it. */
let generation = 0;
let watchdog: NodeJS.Timeout | null = null;

export function telegramConfigured(): boolean {
	return credentials.getApiCredentials() !== null;
}

function newClient(sessionString = '', connectionRetries = 5): TelegramClient {
	const creds = credentials.getApiCredentials();
	if (!creds) throw new Error('Telegram API credentials have not been saved yet');
	return new TelegramClient(new StringSession(sessionString), creds.apiId, creds.apiHash, { connectionRetries });
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)) || 'unknown error';

/** gramJS RPC errors carry Telegram's own code; plain Errors (timeouts, socket failures) don't. */
const rpcCode = (err: unknown): string | undefined => (err as { errorMessage?: string } | null)?.errorMessage;

function formatDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 90) return `${s}s`;
	const m = Math.round(s / 60);
	return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
}

/** Best-effort close of a client we no longer want. Never throws and never hangs the caller. */
async function retire(old: TelegramClient): Promise<void> {
	try {
		// destroy() (not just disconnect()) also stops gramJS's update loop, which otherwise keeps
		// pinging a dead socket and dumping an `Error: TIMEOUT` stack every few seconds.
		await withTimeout(old.destroy(), TEARDOWN_TIMEOUT_MS, 'Telegram disconnect');
	} catch (err) {
		logger.warn('telegram', `Could not cleanly close the old Telegram connection: ${errorText(err)}`);
	}
}

/**
 * connect() resolves FALSE rather than throwing when it can't reach Telegram, so awaiting it
 * proves nothing. Check the flag, then make a real authenticated round trip — that also
 * surfaces a revoked session here instead of on the first channel poll.
 */
async function connectAndVerify(c: TelegramClient): Promise<void> {
	const ok = await withTimeout(c.connect(), CONNECT_TIMEOUT_MS, 'Telegram connect');
	if (!ok || !c.connected) throw new Error('could not establish a connection to Telegram');
	await withTimeout(c.getMe(), VERIFY_TIMEOUT_MS, 'Telegram session check');
}

function markUnauthorized(code: string): void {
	if (linkState === 'unauthorized') return;
	const old = client;
	client = null;
	linkState = 'unauthorized';
	lastError = `Telegram rejected the saved session (${code}) — log in again from Admin → Connections`;
	downSince ??= Date.now();
	logger.error('telegram', lastError);
	if (old) void retire(old);
}

/**
 * Rebuilds the link from the saved session. Builds and verifies a brand-new client BEFORE
 * discarding anything it can't replace, and uses a fresh client rather than poking the old one
 * because gramJS's own reconnect is what got stuck: its final retry fails silently and leaves
 * every later request queued forever.
 */
async function reconnect(reason: string | null): Promise<void> {
	const session = credentials.getSession();
	if (!session) return;
	const gen = generation;

	if (linkState === 'connected') {
		linkState = 'reconnecting';
		downSince = Date.now();
		logger.warn('telegram', `Connection lost — ${reason}. Rebuilding it from the saved session.`);
	} else if (linkState === 'logged-out') {
		linkState = 'reconnecting';
		downSince ??= Date.now();
	}

	reconnectAttempts++;
	const old = client;
	client = null; // nothing should keep using a link we've declared dead
	if (old) void retire(old);

	// One attempt per client: the outer loop (watchdog + backoff) is the retry policy, and a
	// connect that outlives our timeout must not keep retrying in the background.
	let fresh: TelegramClient | null = null;
	try {
		fresh = newClient(session.sessionString, 1);
		await connectAndVerify(fresh);
		if (gen !== generation) {
			void retire(fresh); // a login or logout happened while we were connecting
			return;
		}
		client = fresh;
		connectedPhone = session.phone;
		const outage = downSince ? ` after ${formatDuration(Date.now() - downSince)} down` : '';
		const attempts = reconnectAttempts > 1 ? ` (attempt ${reconnectAttempts})` : '';
		logger.info('telegram', `Reconnected as ${session.phone}${outage}${attempts}`);
		linkState = 'connected';
		lastError = null;
		downSince = null;
		consecutiveFailures = 0;
		reconnectAttempts = 0;
		nextReconnectAt = 0;
		deadTicks = 0;
		lastSuccessAt = Date.now();
	} catch (err) {
		if (fresh) void retire(fresh);
		if (gen !== generation) return;
		const code = rpcCode(err);
		if (code && FATAL_AUTH_ERRORS.has(code)) {
			markUnauthorized(code);
			return;
		}
		lastError = errorText(err);
		const delay = Math.min(BACKOFF_BASE_MS * 2 ** (reconnectAttempts - 1), BACKOFF_MAX_MS);
		nextReconnectAt = Date.now() + delay;
		logger.error('telegram', `Reconnect attempt ${reconnectAttempts} failed: ${lastError} — retrying in ${formatDuration(delay)}`);
	}
}

function triggerReconnect(reason: string | null): void {
	if (reconnectInFlight) return;
	if (linkState === 'unauthorized' || !sessionSaved) return;
	if (Date.now() < nextReconnectAt) return;
	reconnectInFlight = reconnect(reason)
		.catch((err) => logger.error('telegram', `Reconnect crashed: ${errorText(err)}`))
		.finally(() => {
			reconnectInFlight = null;
		});
}

/**
 * Runs for as long as a session is saved. Catches the two ways the link dies without any
 * request failing first: gramJS reporting its socket closed and never recovering, and a
 * reconnect attempt that failed and is waiting out its backoff.
 */
function checkHealth(): void {
	try {
		if (!sessionSaved || linkState === 'unauthorized' || linkState === 'logged-out') return;
		if (linkState === 'connected') {
			if (client?.connected) {
				deadTicks = 0;
				return;
			}
			if (++deadTicks < WATCHDOG_TICKS_BEFORE_REPLACE) return;
			triggerReconnect(`gramJS reports the connection closed and it did not recover on its own (${formatDuration(deadTicks * WATCHDOG_INTERVAL_MS)})`);
			return;
		}
		triggerReconnect(lastError);
	} catch (err) {
		logger.error('telegram', `Health check failed: ${errorText(err)}`);
	}
}

function startWatchdog(): void {
	if (watchdog) return;
	watchdog = setInterval(checkHealth, WATCHDOG_INTERVAL_MS);
	watchdog.unref();
}

/** Why the link can't be used right now, in words an admin can act on. */
function describeDown(): string {
	switch (linkState) {
		case 'logged-out':
			return 'no Telegram account is logged in';
		case 'unauthorized':
			return lastError ?? 'Telegram rejected the saved session — log in again';
		case 'reconnecting': {
			const down = downSince ? `down ${formatDuration(Date.now() - downSince)}, ` : '';
			return `Telegram connection is down (${down}reconnect attempt ${reconnectAttempts}${lastError ? `, last error: ${lastError}` : ''})`;
		}
		default:
			return client ? 'Telegram connection is closed and gramJS has not recovered it yet' : 'Telegram client not connected';
	}
}

function requireClient(): TelegramClient {
	if (client && linkState === 'connected' && client.connected) return client;
	throw new TelegramUnavailableError(describeDown());
}

/**
 * What a failed request tells us about the link. A Telegram RPC error ("channel is private",
 * "username not occupied", flood wait) proves the link works — it answered. A timeout or socket
 * error proves nothing is getting through; enough of those in a row and the link is rebuilt.
 */
function recordFailure(err: unknown): void {
	const code = rpcCode(err);
	if (code) {
		if (FATAL_AUTH_ERRORS.has(code)) markUnauthorized(code);
		else {
			consecutiveFailures = 0;
			lastSuccessAt = Date.now();
		}
		return;
	}
	consecutiveFailures++;
	lastError = errorText(err);
	if (consecutiveFailures >= FAILURES_BEFORE_RECONNECT) {
		triggerReconnect(`${consecutiveFailures} requests in a row failed at the transport level (last: ${lastError})`);
	}
}

/** Runs one Telegram request against the live link, bounded by `timeoutMs` (none for large downloads) and tracked for health. */
async function call<T>(label: string, fn: (c: TelegramClient) => Promise<T>, timeoutMs?: number): Promise<T> {
	const c = requireClient();
	try {
		const work = fn(c);
		const result = await (timeoutMs ? withTimeout(work, timeoutMs, `Telegram ${label}`) : work);
		consecutiveFailures = 0;
		lastSuccessAt = Date.now();
		return result;
	} catch (err) {
		recordFailure(err);
		throw err;
	}
}

/** Called from the pipeline worker's startup — reconnects a saved session, if any, and keeps it alive afterwards. */
export async function initFromSavedSession(): Promise<void> {
	const session = credentials.getSession();
	if (!session) return;

	// A network blip or transient failure must not force a re-login — only an explicit logout()
	// clears the saved session. The watchdog keeps retrying a failed first connect, instead of
	// leaving the adapter dead until the next restart as it used to.
	sessionSaved = true;
	connectedPhone = session.phone;
	startWatchdog();
	reconnectInFlight = reconnect(null)
		.catch((err) => logger.error('telegram', `Startup connect crashed: ${errorText(err)}`))
		.finally(() => {
			reconnectInFlight = null;
		});
	await reconnectInFlight;
}

export function getClient(): TelegramClient | null {
	return client;
}

export interface TelegramStatus {
	credentialsConfigured: boolean;
	/** True only while the link is live right now. */
	connected: boolean;
	/** The logged-in account — kept while the link is down, so the panel doesn't offer a pointless re-login. */
	phone: string | null;
	state: TelegramLinkState;
	/** Why the link is down, when it is. */
	error: string | null;
	downSince: string | null;
	lastSuccessAt: string | null;
}

export function getStatus(): TelegramStatus {
	return {
		credentialsConfigured: telegramConfigured(),
		connected: linkState === 'connected',
		phone: sessionSaved ? connectedPhone : null,
		state: linkState,
		error: linkState === 'connected' ? null : lastError,
		downSince: downSince ? new Date(downSince).toISOString() : null,
		lastSuccessAt: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null
	};
}

export function saveApiCredentials(apiId: number, apiHash: string): void {
	credentials.saveApiCredentials(apiId, apiHash);
}

export async function startLogin(phoneNumber: string): Promise<void> {
	if (!telegramConfigured()) throw new Error('Save Telegram API ID/hash before logging in');

	const creds = credentials.getApiCredentials()!;
	const loginClient = newClient();
	await loginClient.connect();

	const sent = await loginClient.sendCode({ apiId: creds.apiId, apiHash: creds.apiHash }, phoneNumber);
	pendingLogin = { client: loginClient, phoneNumber, phoneCodeHash: sent.phoneCodeHash, phase: 'code-sent' };
}

/** Returns 'connected' or 'password-needed' depending on whether this account has 2FA enabled. */
export async function verifyCode(code: string): Promise<'connected' | 'password-needed'> {
	if (!pendingLogin || pendingLogin.phase !== 'code-sent') throw new Error('No login in progress — start again');

	try {
		await pendingLogin.client.invoke(
			new Api.auth.SignIn({
				phoneNumber: pendingLogin.phoneNumber,
				phoneCodeHash: pendingLogin.phoneCodeHash,
				phoneCode: code
			})
		);
		await completeLogin(pendingLogin.client, pendingLogin.phoneNumber);
		return 'connected';
	} catch (err) {
		if ((err as { errorMessage?: string }).errorMessage === 'SESSION_PASSWORD_NEEDED') {
			pendingLogin.phase = 'password-needed';
			return 'password-needed';
		}
		pendingLogin = null;
		throw err;
	}
}

export async function verifyPassword(password: string): Promise<void> {
	if (!pendingLogin || pendingLogin.phase !== 'password-needed') throw new Error('No password step in progress — start again');

	try {
		const passwordInfo = await pendingLogin.client.invoke(new Api.account.GetPassword());
		const passwordSrpCheck = await computeCheck(passwordInfo, password);
		await pendingLogin.client.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));
		await completeLogin(pendingLogin.client, pendingLogin.phoneNumber);
	} catch (err) {
		pendingLogin = null;
		throw err;
	}
}

async function completeLogin(loginClient: TelegramClient, phoneNumber: string): Promise<void> {
	const sessionString = loginClient.session.save() as unknown as string;
	credentials.saveSession(sessionString, phoneNumber);
	generation++; // any reconnect already in flight is now working from a stale session
	const previous = client;
	client = loginClient;
	connectedPhone = phoneNumber;
	pendingLogin = null;
	sessionSaved = true;
	linkState = 'connected';
	lastError = null;
	downSince = null;
	lastSuccessAt = Date.now();
	consecutiveFailures = 0;
	reconnectAttempts = 0;
	nextReconnectAt = 0;
	deadTicks = 0;
	startWatchdog();
	if (previous && previous !== loginClient) void retire(previous);
	logger.info('telegram', `Logged in as ${phoneNumber}`);
}

export async function logout(): Promise<void> {
	generation++;
	const old = client;
	client = null;
	if (old) {
		try {
			// Bounded: on a dead link this call never answers, and logout must still clear the session.
			await withTimeout(old.invoke(new Api.auth.LogOut()), TEARDOWN_TIMEOUT_MS, 'Telegram logout');
		} catch (err) {
			logger.error('telegram', `Logout call failed (clearing local session anyway): ${errorText(err)}`);
		}
		await retire(old);
	}
	connectedPhone = null;
	pendingLogin = null;
	sessionSaved = false;
	linkState = 'logged-out';
	lastError = null;
	downSince = null;
	consecutiveFailures = 0;
	reconnectAttempts = 0;
	nextReconnectAt = 0;
	deadTicks = 0;
	credentials.clearSession();
}

/** Used by the adapter — resolves a channel and fetches its most recent messages. */
export async function fetchChannelMessages(channelIdentifier: string, limit: number) {
	return call(
		`fetch of "${channelIdentifier}"`,
		async (c) => {
			const entity = await c.getEntity(channelIdentifier);
			const messages = await c.getMessages(entity, { limit });
			return { entity, messages };
		},
		REQUEST_TIMEOUT_MS
	);
}

/**
 * Re-fetches a single message by id and downloads its attached media — used by
 * pipeline/publish.ts (self-host mode, at publish time) and the live telegram-proxy
 * route (proxy mode, on every view). Telegram media has no public URL; this
 * authenticated call is the only way to get the bytes.
 */
export async function downloadMessageMedia(channelUsername: string, messageId: string): Promise<Buffer | null> {
	// No timeout on downloads: a large video legitimately takes a while. They still fail fast
	// when the link is down and still count towards its health.
	return call(`media download from "${channelUsername}"`, async (c) => {
		const entity = await c.getEntity(channelUsername);
		const [message] = await c.getMessages(entity, { ids: [Number(messageId)] });
		if (!message) return null;
		const buffer = await message.downloadMedia();
		return buffer && typeof buffer !== 'string' ? buffer : null;
	});
}

/**
 * Downloads the preview image Telegram stores with a video or GIF (its largest thumbnail),
 * so feeds can show a poster without fetching the whole video. Null when there is none.
 */
export async function downloadMessageThumb(channelUsername: string, messageId: string): Promise<Buffer | null> {
	return call(`thumbnail download from "${channelUsername}"`, async (c) => {
		const entity = await c.getEntity(channelUsername);
		const [message] = await c.getMessages(entity, { ids: [Number(messageId)] });
		if (!message?.media) return null;
		const media = message.media as { document?: { thumbs?: unknown[] }; photo?: { sizes?: unknown[] } };
		const sizes = media.document?.thumbs ?? media.photo?.sizes ?? [];
		if (sizes.length === 0) return null;
		const buffer = await message.downloadMedia({ thumb: sizes.length - 1 });
		return buffer && typeof buffer !== 'string' ? buffer : null;
	});
}

/** Downloads a channel's current avatar — same on-demand, no-public-URL reasoning as downloadMessageMedia. */
export async function downloadChannelAvatar(channelUsername: string): Promise<Buffer | null> {
	return call(`avatar download for "${channelUsername}"`, async (c) => {
		const entity = await c.getEntity(channelUsername);
		const photo = await c.downloadProfilePhoto(entity);
		return photo && typeof photo !== 'string' ? photo : null;
	});
}
