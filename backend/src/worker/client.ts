/**
 * The API's handle on the pipeline worker.
 *
 * node:sqlite is synchronous and runs on whichever thread calls it, so before this split any
 * long write or CPU-heavy pass (deleting a big source, a retention sweep, the storyline
 * backfill) stopped every API request until it finished - on 2026-11-20 one delete froze the
 * site for four minutes (issue #2). Now the main thread only serves HTTP and the pipeline
 * runs in a worker thread (worker/pipelineWorker.ts) with its own SQLite connection. In WAL
 * mode readers never wait for the writer, so the API keeps answering whatever the worker is
 * doing. Admin edits still write from this thread and can wait for the worker's current
 * transaction (busy_timeout, see storage/db/index.ts), which is why long jobs commit in
 * short batches (inChunkedTransactions).
 *
 * The API never imports pipeline/, queue/, ingestion/ or telegram/ - those would run here,
 * on the API thread, with state the worker can't see. It calls `pipeline.<method>()` instead
 * (worker/methods.ts), enforced by scripts/check-thread-boundary.mjs at build time.
 *
 * If the worker dies it is started again after 1 s, 5 s, then 30 s; calls made meanwhile fail
 * at once with a 503 rather than hanging.
 */
import { Worker } from 'node:worker_threads';
import { logger } from '../storage/db/logs.js';
import type { PipelineMethods } from './methods.js';
import type { EngineStatus, WithTransfer, WorkerMessage } from './protocol.js';

const RESTART_BACKOFF_MS = [1_000, 5_000, 30_000];
/** A worker that stayed up this long resets the backoff: its next crash is a new incident. */
const HEALTHY_AFTER_MS = 5 * 60_000;
/** Status readouts give up after this, so a busy worker can't pile up dashboard requests. */
const STATUS_TIMEOUT_MS = 15_000;
const TIMEOUTS: Partial<Record<keyof PipelineMethods, number>> = {
	pipelineStats: STATUS_TIMEOUT_MS,
	telegramStatus: STATUS_TIMEOUT_MS,
	cancelSynthesis: STATUS_TIMEOUT_MS
};

class PipelineUnavailableError extends Error {
	readonly statusCode = 503;
}

interface Pending {
	method: string;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer?: NodeJS.Timeout;
}

let worker: Worker | null = null;
let startedAt = 0;
let crashes = 0;
let nextId = 1;
const pending = new Map<number, Pending>();

const UNKNOWN_ENGINE: EngineStatus = { reachable: null, backfillRatePerMin: null, lastTickAt: null };
let engine: EngineStatus = { ...UNKNOWN_ENGINE };

/** The storyline engine's status as of the worker's last storyline tick (unknown while the worker is starting). */
export function engineStatus(): EngineStatus {
	return engine;
}

function workerUrl(): URL {
	// Built: dist/worker/client.js next to pipelineWorker.js. `npm run dev` runs the .ts
	// sources under tsx, whose loader the worker inherits (execArgv).
	const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
	return new URL(`./pipelineWorker${ext}`, import.meta.url);
}

function onMessage(msg: WorkerMessage) {
	if (msg.kind === 'engine') {
		engine = msg.status;
		return;
	}
	if (msg.kind === 'ready') {
		logger.info('worker', 'Pipeline worker started');
		return;
	}
	const p = pending.get(msg.id);
	if (!p) return; // timed out already
	pending.delete(msg.id);
	clearTimeout(p.timer);
	if (msg.kind === 'result') p.resolve(msg.value);
	else p.reject(Object.assign(new Error(msg.message), msg.statusCode ? { statusCode: msg.statusCode } : {}));
}

function spawn() {
	const w = new Worker(workerUrl(), { name: 'pipeline' });
	worker = w;
	startedAt = Date.now();
	w.on('message', onMessage);
	w.on('error', (err: Error) => logger.error('worker', `Pipeline worker threw: ${err.stack ?? err.message}`));
	w.on('exit', (code) => {
		if (worker !== w) return;
		worker = null;
		engine = { ...UNKNOWN_ENGINE };
		for (const [id, p] of pending) {
			clearTimeout(p.timer);
			p.reject(new PipelineUnavailableError(`The pipeline worker stopped before answering ${p.method}`));
			pending.delete(id);
		}
		if (Date.now() - startedAt >= HEALTHY_AFTER_MS) crashes = 0;
		const delay = RESTART_BACKOFF_MS[Math.min(crashes, RESTART_BACKOFF_MS.length - 1)];
		crashes++;
		logger.error('worker', `Pipeline worker exited (code ${code}) — restarting it in ${delay / 1000}s`);
		setTimeout(spawn, delay);
	});
}

/** Starts the pipeline worker. Call once, after migrate() (the worker assumes the schema exists). */
export function startPipelineWorker() {
	if (!worker) spawn();
}

function call(method: string, args: unknown[]): Promise<unknown> {
	const w = worker;
	if (!w) return Promise.reject(new PipelineUnavailableError('The pipeline worker is restarting — try again in a few seconds'));
	return new Promise((resolve, reject) => {
		const id = nextId++;
		const entry: Pending = { method, resolve, reject };
		const timeoutMs = TIMEOUTS[method as keyof PipelineMethods];
		if (timeoutMs) {
			entry.timer = setTimeout(() => {
				pending.delete(id);
				reject(new PipelineUnavailableError(`The pipeline worker did not answer ${method} within ${timeoutMs / 1000}s`));
			}, timeoutMs);
		}
		pending.set(id, entry);
		w.postMessage({ id, method, args });
	});
}

type Unwrap<T> = T extends WithTransfer<infer U> ? U : T;
type Remote<M> = {
	[K in keyof M]: M[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Unwrap<Awaited<R>>> : never;
};

/** `await pipeline.pollSource(id)` runs worker/methods.ts's pollSource in the worker. */
export const pipeline = new Proxy({} as Remote<PipelineMethods>, {
	// 'then' stays undefined so the proxy itself is never mistaken for a promise.
	get: (_target, method) => (typeof method === 'string' && method !== 'then' ? (...args: unknown[]) => call(method, args) : undefined)
});
