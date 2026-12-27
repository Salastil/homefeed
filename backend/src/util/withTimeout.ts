/**
 * Races `work` against a timer and rejects with `<label> timed out after Ns` if the timer wins.
 *
 * A hang never rejects, so a try/catch around an await cannot protect against one — only a
 * timer can. The losing promise can't be cancelled (gramJS has no per-call abort, and not
 * every adapter takes an AbortSignal), so it is left pending, but its eventual rejection is
 * swallowed explicitly: an unhandled rejection surfacing minutes after we stopped waiting
 * would take the whole process down under Node's default policy. Leaking one abandoned
 * promise beats wedging the caller.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
	work.catch(() => {});
	let timer: NodeJS.Timeout;
	return Promise.race([
		work.finally(() => clearTimeout(timer)),
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
			// Never hold the process open just for this timer.
			timer.unref();
		})
	]);
}
