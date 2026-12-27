// Fails the build if the API thread can load pipeline code (issue #2, see src/worker/client.ts).
//
// Walks every static import reachable from src/index.ts - the main thread's entry point - and
// reports any that lands in pipeline/, queue/, ingestion/ or telegram/. Those run in the
// pipeline worker; loaded on the main thread they would start a second copy of their state
// (a second Telegram client, scheduler intervals, caches the worker never sees) and put
// their heavy work back on the thread that serves requests. Type-only imports are fine: they
// are erased at compile time. The worker's own entry (src/worker/pipelineWorker.ts) is not
// walked, and src/worker/methods.ts is reached from the client only through `import type`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const ENTRY = path.join(SRC, 'index.ts');
const WORKER_ONLY = ['pipeline', 'queue', 'ingestion', 'telegram'];

// `import x from './y.js'`, `import './y.js'`, `export ... from './y.js'` and `import('./y.js')`,
// skipping `import type` / `export type`. Relative specifiers only: packages aren't ours to police.
const IMPORT_RE = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function resolve(from, spec) {
	const base = path.resolve(path.dirname(from), spec);
	for (const candidate of [base.replace(/\.js$/, '.ts'), base, `${base}.ts`, path.join(base, 'index.ts')]) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
	}
	return null;
}

const seen = new Map(); // file -> the file that first imported it
const queue = [ENTRY];
seen.set(ENTRY, null);
const violations = [];

while (queue.length > 0) {
	const file = queue.shift();
	const text = fs.readFileSync(file, 'utf8');
	for (const m of text.matchAll(IMPORT_RE)) {
		const typeOnly = !!m[2];
		const spec = m[3] ?? m[4];
		if (typeOnly || !spec) continue;
		const target = resolve(file, spec);
		if (!target || seen.has(target)) continue;
		seen.set(target, file);
		const top = path.relative(SRC, target).split(path.sep)[0];
		if (WORKER_ONLY.includes(top)) violations.push(target);
		else queue.push(target);
	}
}

if (violations.length > 0) {
	console.error('The API thread imports pipeline-worker code (see src/worker/client.ts):');
	for (const v of violations) {
		const chain = [];
		for (let f = v; f; f = seen.get(f)) chain.unshift(path.relative(SRC, f));
		console.error(`  ${chain.join(' -> ')}`);
	}
	console.error('Call it through `pipeline` from src/worker/client.ts instead (add a method to src/worker/methods.ts).');
	process.exit(1);
}
console.log(`Thread boundary OK: ${seen.size} modules reachable from src/index.ts, none of them worker-only.`);
