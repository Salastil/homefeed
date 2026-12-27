import type { FastifyInstance } from 'fastify';
import * as installedWidgetsDb from '../storage/db/installedWidgets.js';
import { hasPrivateAccess } from '../api/privateAccess.js';
import { loadedWidgets } from './registry.js';
import type { InstalledWidget } from '../storage/db/types.js';

// A widget the admin marks private (Widgets tab) is for visitors who have unlocked private
// access - the same password and cookie as private categories. Everyone else gets no trace
// of it: /api/widgets leaves it out (api/public.ts), and its public data routes answer as if
// it had nothing to show (the hook below). Only GETs are gated: the AI Usage reporter's POSTs
// carry their own token.

export function visibleTo(widget: InstalledWidget, req: { cookies?: Record<string, string | undefined> }): boolean {
	return widget.enabled && (!widget.isPrivate || hasPrivateAccess(req));
}

const WIDGET_ROUTE = /^\/api\/widget\/([a-z0-9-]+)(?:\/|$)/;

export function registerPrivateWidgetGate(app: FastifyInstance) {
	app.addHook('preHandler', async (req, reply) => {
		if (req.method !== 'GET' && req.method !== 'HEAD') return;
		const path = req.url.split('?')[0];
		const match = WIDGET_ROUTE.exec(path);
		if (!match) return;
		const widget = installedWidgetsDb.getInstalled(match[1]);
		if (!widget?.isPrivate || hasPrivateAccess(req)) return;
		const fallback = loadedWidgets.get(widget.id)?.privateFallback?.(path);
		// Never let a shared cache hand a locked visitor's answer to someone unlocked, or the reverse.
		reply.header('Cache-Control', 'private, no-store');
		if (fallback === undefined) return reply.code(404).send();
		return reply.send(fallback);
	});
}
