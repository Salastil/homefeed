/**
 * The pipeline worker's entry point (started by worker/client.ts). Owns everything that
 * runs in the background: the scheduler loops, the Telegram session, widget polling, and
 * the heavy admin jobs the API hands over. It opens its own SQLite connection - importing
 * storage/db/index.ts in this thread creates a fresh one - against the database the main
 * thread has already migrated.
 *
 * process.exit() here ends this thread only; the main thread notices and starts a new one.
 */
import { parentPort } from 'node:worker_threads';
import { initFromSavedSession } from '../telegram/client.js';
import { loadAllWidgets } from '../widgets/registry.js';
import { startScheduler } from '../queue/scheduler.js';
import { engineStatus } from '../pipeline/storylines.js';
import { methods, setStartup } from './methods.js';
import { WithTransfer, type RpcRequest, type WorkerMessage } from './protocol.js';

if (!parentPort) throw new Error('pipelineWorker.ts must run as a worker thread (see worker/client.ts)');
const port = parentPort;
const post = (msg: WorkerMessage, transfer: ArrayBuffer[] = []) => port.postMessage(msg, transfer);

// Listening before startup finishes: a call that arrives early waits inside its method for
// the step it needs (see setStartup), instead of failing.
port.on('message', async ({ id, method, args }: RpcRequest) => {
	try {
		const fn = (methods as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
		if (typeof fn !== 'function') throw new Error(`Unknown pipeline method "${method}"`);
		const out = await fn(...args);
		if (out instanceof WithTransfer) post({ kind: 'result', id, value: out.value }, out.transfer);
		else post({ kind: 'result', id, value: out });
	} catch (err) {
		const e = err as Error & { statusCode?: number };
		post({ kind: 'error', id, message: e.message, statusCode: e.statusCode });
	}
});

async function start() {
	const widgets = loadAllWidgets();
	const telegram = widgets.then(() => initFromSavedSession());
	setStartup({ telegram, widgets });
	await telegram;
	startScheduler({ onStorylineTick: () => post({ kind: 'engine', status: { ...engineStatus } }) });
	post({ kind: 'ready' });
}

start().catch((err) => {
	console.error('[worker] Pipeline worker failed to start:', err);
	process.exit(1);
});
