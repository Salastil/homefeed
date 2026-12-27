/**
 * Messages between the API (main thread) and the pipeline worker - see worker/client.ts for
 * why there are two threads. Plain data only: everything here crosses a structured clone.
 */

/** Main → worker: run one of worker/methods.ts's methods. */
export interface RpcRequest {
	id: number;
	method: string;
	args: unknown[];
}

/** Worker → main: a method's result or error, matched to its request by id. */
export type RpcResponse =
	| { kind: 'result'; id: number; value: unknown }
	| { kind: 'error'; id: number; message: string; statusCode?: number };

/** Worker → main, unprompted: the storyline engine's status after a tick (see pipeline/storylines.ts's engineStatus). */
export interface EngineStatus {
	reachable: boolean | null;
	backfillRatePerMin: number | null;
	lastTickAt: string | null;
}

export type WorkerEvent = { kind: 'engine'; status: EngineStatus } | { kind: 'ready' };

export type WorkerMessage = RpcResponse | WorkerEvent;

/**
 * A method result whose ArrayBuffers move to the main thread instead of being copied (the
 * worker loses them). For Telegram media, which can be megabytes per request.
 */
export class WithTransfer<T> {
	constructor(
		readonly value: T,
		readonly transfer: ArrayBuffer[]
	) {}
}

/** An Error that carries the HTTP status the API should answer with (Fastify's error handler reads statusCode). */
export class StatusError extends Error {
	constructor(
		message: string,
		readonly statusCode: number
	) {
		super(message);
	}
}
