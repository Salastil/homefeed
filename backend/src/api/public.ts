import type { FastifyInstance } from 'fastify';
import * as articlesDb from '../storage/db/articles.js';
import * as tagsDb from '../storage/db/tags.js';
import * as eventsDb from '../storage/db/events.js';
import * as categoriesDb from '../storage/db/categories.js';
import * as settingsDb from '../storage/db/settings.js';
import * as installedWidgetsDb from '../storage/db/installedWidgets.js';
import { getKv } from '../storage/db/widgetKv.js';
import type { WidgetReport } from '../widgets/report.js';
import type { MergedArticle, Tag, WidgetSlot } from '../storage/db/types.js';

import { hasPrivateAccess } from './privateAccess.js';
import { visibleTo } from '../widgets/privacy.js';

/** Plug-in widgets that render in the top bar rather than the widget row. */
export const TOP_BAR_WIDGETS = new Set(['searchbar']);
/** Widgets shown in the ticker strip under the widget row (issue #1, comment 622, option B). */
export const TICKER_WIDGETS = new Set(['stocks', 'poe2', 'aiusage']);
/** A placeholder slot id: an open position in the widget row, kept until a new widget fills it. */
export const EMPTY_SLOT = 'empty';

/**
 * The widget row's slots, from the admin's layout (Widgets tab) or, when none is saved, from
 * the widget order. Top-bar and ticker widgets never take a slot; where the Markets/PoE2 slot
 * used to be there is an open slot instead. Disabled widgets are dropped, empty slots removed
 * (an explicit open slot stays), and any enabled widget the saved layout doesn't mention gets
 * a slot of its own at the end, so a newly installed widget still shows.
 */
export function resolveWidgetSlots(saved: WidgetSlot[], enabledInOrder: string[]): WidgetSlot[] {
	const rowWidgets = enabledInOrder.filter((id) => !TOP_BAR_WIDGETS.has(id) && !TICKER_WIDGETS.has(id));
	const enabled = new Set([...rowWidgets, EMPTY_SLOT]);
	let slots: WidgetSlot[];
	if (saved.length > 0) {
		slots = saved.map((s) => {
			const kept = s.widgets.filter((w) => enabled.has(w));
			// A slot that only held ticker widgets becomes the open slot.
			const wasTicker = kept.length === 0 && s.widgets.some((w) => TICKER_WIDGETS.has(w));
			return { widgets: wasTicker ? [EMPTY_SLOT] : kept, rotateSeconds: s.rotateSeconds || 8 };
		});
	} else {
		slots = [];
		for (const id of enabledInOrder) {
			if (TOP_BAR_WIDGETS.has(id)) continue;
			if (TICKER_WIDGETS.has(id)) {
				if (!slots.some((s) => s.widgets[0] === EMPTY_SLOT)) slots.push({ widgets: [EMPTY_SLOT], rotateSeconds: 8 });
				continue;
			}
			slots.push({ widgets: [id], rotateSeconds: 8 });
		}
	}
	const placed = new Set(slots.flatMap((s) => s.widgets));
	for (const id of rowWidgets) if (!placed.has(id)) slots.push({ widgets: [id], rotateSeconds: 8 });
	return slots.filter((s) => s.widgets.length > 0);
}

// The DB keeps article.video.url as the real upstream URL (video-proxy.ts needs it to
// know what to fetch) — this rewrites it to the proxy route for any API response, so
// the visitor's browser never hotlinks the source's CDN directly. YouTube is excluded:
// it's rendered as a youtube.com iframe embed, not hotlinked media, so there's nothing
// to proxy.
function presentArticle(article: MergedArticle): MergedArticle {
	if (!article.video || article.video.provider === 'youtube') return article;
	return { ...article, video: { ...article.video, url: `/media/video-proxy?articleId=${article.id}` } };
}

export async function registerPublicRoutes(app: FastifyInstance) {
	app.get('/api/feed', async (req) => {
		const { category, geo, eventId, tag, kind, before, limit } = req.query as Record<string, string | undefined>;
		return articlesDb
			.queryFeed(
				{
					category,
					geo,
					eventId,
					tag,
					kind: kind === 'wire' || kind === 'general' ? kind : undefined,
					before,
					limit: limit ? Number(limit) : undefined
				},
				hasPrivateAccess(req)
			)
			.map(presentArticle);
	});

	app.get('/api/article/:id', async (req, reply) => {
		const { id } = req.params as { id: string };
		const article = articlesDb.getArticle(id);
		if (!article) return reply.code(404).send({ error: 'not found' });
		// 404 rather than 403 for a private article behind a paywall of sorts — an
		// unauthenticated visitor shouldn't be able to tell the difference between
		// "doesn't exist" and "exists but is private."
		if (!hasPrivateAccess(req)) {
			const privateNames = new Set(categoriesDb.listPrivateCategoryNames());
			if (article.category.some((c) => privateNames.has(c))) {
				return reply.code(404).send({ error: 'not found' });
			}
		}
		return presentArticle(article);
	});

	// The embedding is a clustering artifact (hundreds of full-precision floats per tag,
	// ~15KB each) that no client reads — the frontend's Tag type doesn't even declare it.
	// Shipping it made /api/tags ~19MB across ~1300 tags, and because the article page
	// SSR-fetches tags to turn its handful of tag ids into labels, SvelteKit inlined that
	// whole dump into every single article page. One article view cost ~9.7MB on the wire
	// and those pages were 79% of this site's total egress, saturating the uplink in
	// bursts whenever a crawler walked them.
	function presentTag(tag: Tag) {
		const { embedding: _embedding, ...rest } = tag;
		return rest;
	}

	app.get('/api/tags', async () => {
		return tagsDb.listActiveTags().map(presentTag);
	});

	app.get('/api/tag/:slug', async (req, reply) => {
		const { slug } = req.params as { slug: string };
		const tag = tagsDb.getTagBySlug(slug);
		if (!tag) return reply.code(404).send({ error: 'not found' });
		return presentTag(tag);
	});

	app.get('/api/events', async () => {
		// Public fields only — sourceIds, keywords etc. stay admin-only. lastRecapAt is
		// safe to expose (just a timestamp, no source/keyword detail) and lets the
		// tracked-event page show when the next AI recap is due.
		return eventsDb.listEvents().map((e) => ({
			id: e.id,
			name: e.name,
			active: e.active,
			recapIntervalHours: e.recapIntervalHours,
			lastRecapAt: e.lastRecapAt,
			isSpillover: e.isSpillover
		}));
	});

	// Drives the site nav — admin-editable (add/remove/reorder) via /api/admin/categories,
	// per the "user may have no interest in Business or Culture" requirement. Private
	// categories are omitted entirely for anyone without a valid private-access cookie,
	// so they don't even show up as a nav tab to unlock.
	app.get('/api/categories', async (req) => {
		const categories = categoriesDb.listCategories();
		if (hasPrivateAccess(req)) return categories;
		return categories.filter((c) => !c.isPrivate);
	});

	// Per-widget enable flags for the 4 built-ins, plus `order` — every installed widget's
	// id (built-in or uploaded), admin-sortable via the Widgets tab, in exactly the
	// sequence Sidebar.svelte renders. Weather/Stocks/PoE2's backend pollers are also
	// gated on the 4 flags (see scheduler.ts). `pluggable` is a lookup array (displayName/
	// frontendEntry) for the *enabled* uploaded widgets referenced in `order` — Sidebar.svelte
	// looks an id up there when it isn't one of the 4 built-in keys, and skips it entirely
	// if not found (disabled) — see widgets/registry.ts, GenericWidgetCard/DynamicWidgetSlot.
	// A private widget counts as switched off for anyone who hasn't unlocked private access
	// (see widgets/privacy.ts), so it's left out of everything below.
	app.get('/api/widgets', async (req, reply) => {
		const { widgets, widgetOrder, widgetSlots } = settingsDb.getSettings();
		const installed = installedWidgetsDb.listInstalled();
		const visible = installed.filter((w) => visibleTo(w, req));
		const visibleIds = new Set(visible.map((w) => w.id));
		const pluggable = visible
			.filter((w) => w.source === 'uploaded')
			.map((w) => ({ id: w.id, displayName: w.displayName, frontendEntry: w.frontendEntry }));
		const enabledInOrder = visible.map((w) => w.id);
		const hidden = new Set(installed.filter((w) => w.isPrivate && !visibleIds.has(w.id)).map((w) => w.id));
		if (installed.some((w) => w.isPrivate)) reply.header('Cache-Control', 'private, no-store');
		return {
			weather: widgets.weather && !hidden.has('weather'),
			stocks: widgets.stocks && !hidden.has('stocks'),
			bookmarks: widgets.bookmarks && !hidden.has('bookmarks'),
			poe2: widgets.poe2 && !hidden.has('poe2'),
			order: widgetOrder.filter((id) => !hidden.has(id)),
			pluggable,
			slots: resolveWidgetSlots(widgetSlots, enabledInOrder),
			topBar: enabledInOrder.filter((id) => TOP_BAR_WIDGETS.has(id)),
			ticker: enabledInOrder.filter((id) => TICKER_WIDGETS.has(id))
		};
	});

	// Generic live-data feed any widget (built-in or uploaded) can publish to via
	// setKv(id, 'report', ...) in its own poll.run() — see widgets/report.ts. Registered
	// once here rather than per-widget, so it works for a widget uploaded after this
	// process started, with zero new route registration (Fastify refuses routes added
	// after app.listen(), so this is what makes "poll live -> sidebar shows it live" work
	// for an uploaded widget without a restart).
	app.get('/api/widget/:id/report', async (req, reply) => {
		const { id } = req.params as { id: string };
		if (!installedWidgetsDb.getInstalled(id)?.enabled) return reply.code(404).send();
		return { data: getKv<WidgetReport>(id, 'report') };
	});

	// Per-widget public routes (GET /api/widget/weather, /stocks, /bookmarks, /poe2) are
	// registered by each widget's own plugin — see widgets/registry.ts's generic
	// registerPublicRoutes loop in index.ts.
}
