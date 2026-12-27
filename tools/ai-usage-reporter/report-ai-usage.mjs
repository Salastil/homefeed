#!/usr/bin/env node
// Posts Claude's and Antigravity's usage limits to homefeed's AI Usage widget.
//
// Runs on the machine where Claude Code / Antigravity are signed in (a systemd user timer,
// see README.md). It reads the access token each tool already keeps on disk, asks the
// provider for the account's usage, and posts the answer to homefeed unparsed - homefeed
// does the parsing (backend/src/widgets/aiusage/normalize.ts).
//
// It never refreshes a sign-in. When a token has expired (the tool hasn't run for a while)
// that provider is skipped until the tool next runs and refreshes it; refreshing here would
// rotate the refresh token and sign the tool out.
//
// No dependencies; Node 18+.
//
// Environment (all optional except the token):
//   HOMEFEED_URL              default http://localhost:3000
//   HOMEFEED_USAGE_TOKEN      the ingest token from Admin -> Widgets -> AI Usage
//   HOMEFEED_USAGE_TOKEN_FILE default ~/.config/homefeed/usage-token (used when the variable above is unset)
//   CLAUDE_CREDENTIALS        default ~/.claude/.credentials.json
//   ANTIGRAVITY_TOKEN_FILE    default: the newest antigravity-oauth-token under ~/.t3/userdata/providers/antigravity
//   AI_USAGE_PROVIDERS        default "claude,antigravity"
//
// Flags: --dry-run  fetch and print a summary, post nothing.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const HOME = homedir();
const DRY_RUN = process.argv.includes('--dry-run');
const HOMEFEED_URL = (process.env.HOMEFEED_URL || 'http://localhost:3000').replace(/\/+$/, '');
const UA = 'homefeed-usage-reporter/1.0';
const TIMEOUT_MS = 15_000;

const log = (msg) => console.log(`[ai-usage] ${msg}`);

function readJson(file) {
	return JSON.parse(readFileSync(file, 'utf8'));
}

function ingestToken() {
	if (process.env.HOMEFEED_USAGE_TOKEN) return process.env.HOMEFEED_USAGE_TOKEN.trim();
	const file = process.env.HOMEFEED_USAGE_TOKEN_FILE || path.join(HOME, '.config/homefeed/usage-token');
	if (!existsSync(file)) throw new Error(`no ingest token: set HOMEFEED_USAGE_TOKEN or write it to ${file}`);
	return readFileSync(file, 'utf8').trim();
}

async function request(url, { method = 'GET', headers = {}, body } = {}) {
	const res = await fetch(url, {
		method,
		headers: { 'User-Agent': UA, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
		body: body ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${new URL(url).host}${new URL(url).pathname} -> ${res.status} ${text.slice(0, 200)}`);
	return text ? JSON.parse(text) : null;
}

// ---------- Claude ----------
async function claudeUsage() {
	const file = process.env.CLAUDE_CREDENTIALS || path.join(HOME, '.claude/.credentials.json');
	const oauth = readJson(file).claudeAiOauth;
	if (!oauth?.accessToken) throw new Error(`no claudeAiOauth.accessToken in ${file}`);
	if (oauth.expiresAt && oauth.expiresAt < Date.now()) return { skipped: 'sign-in expired; it refreshes the next time Claude Code runs' };
	const usage = await request('https://api.anthropic.com/api/oauth/usage', {
		headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' }
	});
	const s = (w) => (w ? `${w.utilization}%` : '-');
	return { payload: usage, summary: `5h ${s(usage.five_hour)}, week ${s(usage.seven_day)}` };
}

// ---------- Antigravity ----------
function antigravityTokenFile() {
	if (process.env.ANTIGRAVITY_TOKEN_FILE) return process.env.ANTIGRAVITY_TOKEN_FILE;
	const root = path.join(HOME, '.t3/userdata/providers/antigravity');
	const candidates = existsSync(root)
		? readdirSync(root)
				.map((d) => path.join(root, d, 'antigravity-acp/antigravity-oauth-token'))
				.filter((f) => existsSync(f))
		: [];
	if (candidates.length === 0) throw new Error('no Antigravity sign-in found; set ANTIGRAVITY_TOKEN_FILE');
	return candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

async function antigravityUsage() {
	const { token } = readJson(antigravityTokenFile());
	if (!token?.access_token) throw new Error('no token.access_token in the Antigravity sign-in file');
	if (token.expiry && Date.parse(token.expiry) < Date.now()) return { skipped: 'sign-in expired; it refreshes the next time Antigravity runs' };
	// The Code Assist API only hands out the account's project to a client that names itself Antigravity.
	const headers = { Authorization: `Bearer ${token.access_token}`, 'User-Agent': `${UA} antigravity/1.0` };
	const base = 'https://daily-cloudcode-pa.googleapis.com/v1internal';
	const assist = await request(`${base}:loadCodeAssist`, { method: 'POST', headers, body: { metadata: { ideType: 'ANTIGRAVITY' } } });
	const project = typeof assist?.cloudaicompanionProject === 'string' ? assist.cloudaicompanionProject : assist?.cloudaicompanionProject?.id;
	const all = await request(`${base}:fetchAvailableModels`, { method: 'POST', headers, body: project ? { project } : {} });
	// Only what homefeed reads - the full answer is ~90 KB of model capabilities.
	const models = {};
	for (const [id, m] of Object.entries(all?.models ?? {})) {
		models[id] = { displayName: m.displayName, modelProvider: m.modelProvider, quotaInfo: m.quotaInfo };
	}
	const gemini = Object.values(models).find((m) => m.displayName && m.modelProvider === 'MODEL_PROVIDER_GOOGLE' && m.quotaInfo);
	return { payload: { models }, summary: `${Object.keys(models).length} models${gemini ? `, Gemini ${Math.round((1 - gemini.quotaInfo.remainingFraction) * 100)}% used` : ''}` };
}

const PROVIDERS = { claude: claudeUsage, antigravity: antigravityUsage };

async function main() {
	const wanted = (process.env.AI_USAGE_PROVIDERS || 'claude,antigravity').split(',').map((s) => s.trim()).filter(Boolean);
	const token = DRY_RUN ? null : ingestToken();
	let failures = 0;
	for (const name of wanted) {
		const fetchUsage = PROVIDERS[name];
		if (!fetchUsage) {
			log(`${name}: unknown provider`);
			failures++;
			continue;
		}
		try {
			const result = await fetchUsage();
			if (result.skipped) {
				log(`${name}: skipped (${result.skipped})`);
				continue;
			}
			if (!DRY_RUN) {
				await request(`${HOMEFEED_URL}/api/widget/aiusage/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: result.payload });
			}
			log(`${name}: ${result.summary}${DRY_RUN ? ' (dry run, not posted)' : ' -> posted'}`);
		} catch (err) {
			log(`${name}: failed: ${err.message}`);
			failures++;
		}
	}
	process.exitCode = failures > 0 && failures === wanted.length ? 1 : 0;
}

main();
