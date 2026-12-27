import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { WidgetPlugin } from '../types.js';
import { deleteAllKv, getKv, setKv } from '../../storage/db/widgetKv.js';
import * as installedWidgetsDb from '../../storage/db/installedWidgets.js';
import { logger } from '../../storage/db/logs.js';
import { normalizeAntigravity, normalizeClaude, type ProviderId, type ProviderUsage, type UsageWindow } from './normalize.js';

const ID = 'aiusage';

// "AI usage" in the ticker strip: how much of Claude's 5-hour and weekly limits, and of
// Antigravity's model quotas, is used, and when each resets.
//
// The numbers can only be read with the account's own sign-in, which lives on the machine
// that runs Claude Code / Antigravity - not here. So nothing on this server polls: a small
// reporter on that machine (tools/ai-usage-reporter/) reads the usage with the local sign-in
// and posts it to the two endpoints below, authenticated by an ingest token (shown, and
// rotatable, in the admin Widgets tab). The sign-in tokens themselves never leave that
// machine, and this server never refreshes them - refreshing would sign the CLI out.
const PROVIDERS: Record<ProviderId, { label: string; normalize: (body: unknown) => UsageWindow[] }> = {
	claude: { label: 'Claude', normalize: normalizeClaude },
	antigravity: { label: 'Antigravity', normalize: normalizeAntigravity }
};

function ingestToken(): string {
	let token = getKv<string>(ID, 'ingestToken');
	if (!token) {
		token = randomBytes(24).toString('hex');
		setKv(ID, 'ingestToken', token);
	}
	return token;
}

function bearerMatches(req: FastifyRequest): boolean {
	const header = req.headers.authorization;
	const provided = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
	const a = Buffer.from(provided);
	const b = Buffer.from(ingestToken());
	return a.length === b.length && timingSafeEqual(a, b);
}

export function listUsage(): ProviderUsage[] {
	return (Object.keys(PROVIDERS) as ProviderId[]).map((p) => getKv<ProviderUsage>(ID, `usage:${p}`)).filter((u): u is ProviderUsage => !!u);
}

async function ingest(provider: ProviderId, req: FastifyRequest, reply: FastifyReply) {
	if (!bearerMatches(req)) return reply.code(401).send({ error: 'unauthorized' });
	let windows: UsageWindow[];
	try {
		windows = PROVIDERS[provider].normalize(req.body);
	} catch (err) {
		logger.warn(ID, `Rejected ${provider} report: ${(err as Error).message}`);
		return reply.code(400).send({ error: (err as Error).message });
	}
	const usage: ProviderUsage = { provider, label: PROVIDERS[provider].label, windows, reportedAt: new Date().toISOString() };
	setKv(ID, `usage:${provider}`, usage);
	return usage;
}

export const aiUsagePlugin: WidgetPlugin = {
	id: ID,
	displayName: 'AI Usage',
	version: '1.0.0',
	ownedTables: [],

	migrate() {
		ingestToken();
	},

	registerPublicRoutes(app) {
		// Always 200 (empty when switched off): the layout loads this with everything else,
		// and one failing request there would take the whole page down.
		app.get(`/api/widget/${ID}`, async () => ({
			providers: installedWidgetsDb.getInstalled(ID)?.enabled ? listUsage() : []
		}));

		// The provider's payload is posted as-is. Antigravity's model list is ~90 KB.
		for (const provider of Object.keys(PROVIDERS) as ProviderId[]) {
			app.post(`/api/widget/${ID}/${provider}`, { bodyLimit: 512 * 1024 }, (req, reply) => ingest(provider, req, reply));
		}
	},

	privateFallback(path) {
		if (path === `/api/widget/${ID}`) return { providers: [] };
	},

	registerAdminRoutes(app) {
		app.get(`/api/admin/widget/${ID}`, async () => ({ token: ingestToken(), providers: listUsage() }));

		// A new token stops the old one at once - the reporter needs the new one before its next run.
		app.post(`/api/admin/widget/${ID}/token`, async () => {
			setKv(ID, 'ingestToken', randomBytes(24).toString('hex'));
			return { token: ingestToken() };
		});

		// Forget a provider's last report (e.g. no longer used), so it leaves the ticker.
		app.delete(`/api/admin/widget/${ID}/:provider`, async (req, reply) => {
			const { provider } = req.params as { provider: string };
			if (!(provider in PROVIDERS)) return reply.code(404).send();
			setKv(ID, `usage:${provider}`, null);
			return reply.code(204).send();
		});
	},

	uninstall() {
		deleteAllKv(ID);
	}
};
