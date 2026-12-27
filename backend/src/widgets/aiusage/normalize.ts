// Turns each provider's own usage payload into the one shape the ticker draws. The reporter
// (tools/ai-usage-reporter/report-ai-usage.mjs) posts what the provider returned, unparsed,
// so a provider changing its response only ever needs a fix here - never on the machines
// that run the reporter.

export interface UsageWindow {
	/** Stable within a provider ('5h', 'week', 'gemini'...). */
	id: string;
	label: string;
	/** 0-100, rounded to one decimal. */
	usedPercent: number;
	/** When this window's usage goes back to zero; null when the provider doesn't say. */
	resetsAt: string | null;
	/** The window's full length, when known - lets the ticker mark how far through it we are. */
	windowSeconds: number | null;
}

export type ProviderId = 'claude' | 'antigravity';

export interface ProviderUsage {
	provider: ProviderId;
	label: string;
	windows: UsageWindow[];
	/** When the reporter posted it. */
	reportedAt: string;
}

const HOUR = 3600;
const pct = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
const isoOrNull = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

// --- Claude: GET https://api.anthropic.com/api/oauth/usage (the numbers behind /usage) ---
// { five_hour: { utilization: 67, resets_at }, seven_day: {...}, seven_day_opus: {...}|null, ... }
const CLAUDE_WINDOWS: { key: string; id: string; label: string; windowSeconds: number }[] = [
	{ key: 'five_hour', id: '5h', label: '5h', windowSeconds: 5 * HOUR },
	{ key: 'seven_day', id: 'week', label: 'Week', windowSeconds: 7 * 24 * HOUR },
	{ key: 'seven_day_opus', id: 'week-opus', label: 'Opus wk', windowSeconds: 7 * 24 * HOUR },
	{ key: 'seven_day_sonnet', id: 'week-sonnet', label: 'Sonnet wk', windowSeconds: 7 * 24 * HOUR }
];

export function normalizeClaude(body: unknown): UsageWindow[] {
	if (!body || typeof body !== 'object') throw new Error('expected the JSON object /api/oauth/usage returns');
	const raw = body as Record<string, unknown>;
	const windows: UsageWindow[] = [];
	for (const w of CLAUDE_WINDOWS) {
		const v = raw[w.key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
		if (!v || typeof v.utilization !== 'number') continue;
		windows.push({ id: w.id, label: w.label, usedPercent: pct(v.utilization), resetsAt: isoOrNull(v.resets_at), windowSeconds: w.windowSeconds });
	}
	if (windows.length === 0) throw new Error('no five_hour / seven_day usage in the payload');
	return windows;
}

// --- Antigravity: POST https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels ---
// { models: { [id]: { displayName, modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.79, resetTime } } } }
// Models draw on a few shared pools (every Gemini model moves together; Claude and GPT-OSS
// share another). Models are grouped by vendor, and vendors whose numbers are identical are
// shown as one pool ("Claude · GPT") instead of repeating the same bar.
const VENDORS: Record<string, string> = {
	MODEL_PROVIDER_GOOGLE: 'Gemini',
	MODEL_PROVIDER_ANTHROPIC: 'Claude',
	MODEL_PROVIDER_OPENAI: 'GPT'
};

export function normalizeAntigravity(body: unknown): UsageWindow[] {
	const models = (body as { models?: unknown } | null)?.models;
	if (!models || typeof models !== 'object') throw new Error('expected the JSON object fetchAvailableModels returns (with "models")');

	// Per vendor: the most-used model (lowest remaining) and its reset.
	const byVendor = new Map<string, { remaining: number; resetsAt: string | null }>();
	for (const m of Object.values(models as Record<string, any>)) {
		// Internal models (tab completion and the like) have no display name and no reset; they aren't what anyone picks.
		if (!m || typeof m !== 'object' || !m.displayName) continue;
		const q = m.quotaInfo;
		if (!q || typeof q.remainingFraction !== 'number') continue;
		const vendor = VENDORS[m.modelProvider] ?? (typeof m.modelProvider === 'string' ? m.modelProvider.replace(/^MODEL_PROVIDER_/, '') : 'Other');
		const resetsAt = isoOrNull(q.resetTime);
		const prev = byVendor.get(vendor);
		if (!prev || q.remainingFraction < prev.remaining) byVendor.set(vendor, { remaining: q.remainingFraction, resetsAt });
	}
	if (byVendor.size === 0) throw new Error('no model quotas in the payload');

	const pools = new Map<string, { vendors: string[]; remaining: number; resetsAt: string | null }>();
	for (const [vendor, v] of byVendor) {
		const key = `${v.remaining}|${v.resetsAt}`;
		const pool = pools.get(key);
		if (pool) pool.vendors.push(vendor);
		else pools.set(key, { vendors: [vendor], ...v });
	}
	const order = Object.values(VENDORS);
	const rank = (v: string) => (order.includes(v) ? order.indexOf(v) : order.length);
	return [...pools.values()]
		.map((p) => ({ ...p, vendors: p.vendors.sort((a, b) => rank(a) - rank(b)) }))
		.sort((a, b) => rank(a.vendors[0]) - rank(b.vendors[0]))
		.map((p) => ({
			id: p.vendors.join('-').toLowerCase(),
			label: p.vendors.join(' · '),
			usedPercent: pct((1 - p.remaining) * 100),
			resetsAt: p.resetsAt,
			// Antigravity doesn't publish its window lengths, so no "how far through" mark.
			windowSeconds: null
		}));
}
