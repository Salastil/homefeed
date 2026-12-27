/**
 * Everything the API asks of the pipeline worker (see worker/client.ts). Runs in the worker:
 * these are the only entry points from the API into pipeline/, queue/, ingestion/ and
 * telegram/, which the API thread never imports. Every method is async and takes and returns
 * plain data, since arguments and results cross a structured clone.
 */
import * as articlesDb from '../storage/db/articles.js';
import * as eventsDb from '../storage/db/events.js';
import * as installedWidgetsDb from '../storage/db/installedWidgets.js';
import * as settingsDb from '../storage/db/settings.js';
import * as sourcesDb from '../storage/db/sources.js';
import { logger } from '../storage/db/logs.js';
import { applyImportZip } from '../storage/backup.js';
import {
	clearAllArticles,
	clearAllMedia,
	clearSourceContent,
	deleteSourceAndContent,
	reissueArticle,
	reissueSourceContent
} from '../storage/contentCascade.js';
import { OllamaProvider } from '../inference/ollama-provider.js';
import * as ollamaStats from '../inference/stats.js';
import { pollSourceNow } from '../ingestion/poller.js';
import { publishEventRecap } from '../pipeline/publish.js';
import { retagNow } from '../pipeline/storylines.js';
import * as backlogStats from '../queue/backlogStats.js';
import { startWidgetPolling, stopWidgetPolling } from '../queue/scheduler.js';
import * as telegramClient from '../telegram/client.js';
import { loadUploadedWidget, loadedWidgets } from '../widgets/registry.js';
import { StatusError, WithTransfer } from './protocol.js';

let telegramReady: Promise<unknown> = Promise.resolve();
let widgetsReady: Promise<unknown> = Promise.resolve();

/** Called by the worker entry while it starts, so a call that arrives first waits for what it needs. */
export function setStartup(steps: { telegram: Promise<unknown>; widgets: Promise<unknown> }) {
	telegramReady = steps.telegram.catch(() => undefined);
	widgetsReady = steps.widgets.catch(() => undefined);
}

/** Copies a Buffer into an ArrayBuffer of its own, so it can be transferred (a Buffer is often a slice of a shared pool). */
function ownBuffer(buf: Buffer): ArrayBuffer {
	const out = new ArrayBuffer(buf.byteLength);
	new Uint8Array(out).set(buf);
	return out;
}

export const methods = {
	// ---------- status readouts ----------

	/**
	 * The Logs tab's backlog/throughput dashboard. Backlog counts are recomputed from the DB
	 * (no AI calls, but clustering every waiting item is real CPU work - one reason this runs
	 * here), while Ollama throughput and the in-flight call can only be observed as generate()
	 * calls happen, in this thread (see inference/stats.ts).
	 */
	async pipelineStats() {
		const settings = settingsDb.getSettings();
		const backlog = backlogStats.getBacklogSnapshot(settings);
		const throughput = ollamaStats.getThroughput();
		const inFlight = ollamaStats.getInFlight();
		const { lastDirectCycle, lastSynthesisCycle } = backlogStats.getLastCycles();

		// Deliberately conservative: only clusters that actually need an LLM call (2+ items)
		// count, and it's null (rather than a misleading guess) until at least one generate()
		// call has completed, since there's no token-speed data to estimate from yet.
		const estimatedMinutesToClear =
			backlog.clusters.readyNowNeedingSynthesis === 0
				? 0
				: throughput.avgGenerateDurationMs !== null
					? Math.ceil((backlog.clusters.readyNowNeedingSynthesis * throughput.avgGenerateDurationMs) / 60_000)
					: null;

		return {
			timestamp: new Date().toISOString(),
			ollama: { inFlight, ...throughput },
			backlog,
			estimatedMinutesToClear,
			lastDirectCycle,
			lastSynthesisCycle
		};
	},

	/** Aborts the in-flight generate() call (see inference/stats.ts). False when nothing was in flight. */
	async cancelSynthesis(): Promise<boolean> {
		return ollamaStats.cancelInFlight();
	},

	// ---------- actions ----------

	/** Polls one source now. Null when there's no such source. */
	async pollSource(sourceId: string, manual: boolean) {
		const source = sourcesDb.getSource(sourceId);
		if (!source) return null;
		try {
			const ingested = await pollSourceNow(source);
			if (manual) logger.info('poller', `Manual poll of "${source.name}" — ${ingested} new item(s)`, { feed: source.name, sourceId: source.id });
			return { ingested, source: sourcesDb.getSource(sourceId) };
		} catch (err) {
			logger.error('poller', `Immediate poll failed for "${source.name}": ${(err as Error).message}`, { feed: source.name, sourceId: source.id });
			throw err;
		}
	},

	/**
	 * Forces one tracked item's recap now, ignoring its cadence. Still summarizes the window
	 * eventsRecap.ts would (everything since lastRecapAt, or the last 24 h), and still needs
	 * that window to contain something: an AI call with nothing to summarize would invent it.
	 */
	async forceRecap(eventId: string): Promise<{ published: true; title: string } | { published: false; reason: string } | null> {
		const event = eventsDb.getEvent(eventId);
		if (!event) return null;
		if (event.sourceIds.length === 0) return { published: false, reason: 'No sources assigned to this item yet.' };

		const since = event.lastRecapAt ?? new Date(Date.now() - 24 * 3600_000).toISOString();
		const constituents = articlesDb.articlesForEventSince(event.id, since);
		if (constituents.length === 0) return { published: false, reason: 'Nothing new published under this item since its last recap.' };

		const settings = settingsDb.getSettings();
		const providers = {
			embedding: new OllamaProvider(settings.embeddingServiceHost, settings.embeddingServicePort),
			synthesis: new OllamaProvider(settings.synthesisServiceHost, settings.synthesisServicePort)
		};
		try {
			const article = await publishEventRecap(providers, settings, event, constituents);
			eventsDb.markRecapped(event.id);
			logger.info('events', `Manually forced recap for "${event.name}" from ${constituents.length} article(s)`, {
				feed: `${event.name} (tracked)`,
				articleId: article.id
			});
			return { published: true, title: article.title };
		} catch (err) {
			throw new StatusError(`Recap failed: ${(err as Error).message}`, 502);
		}
	},

	/** Names a storyline again from statistics (after its hand-set name was cleared). The engine's name lexicon lives here. */
	async retag(storylineId: string, force: boolean) {
		return retagNow(storylineId, force);
	},

	// ---------- Telegram: the one MTProto session lives in this thread ----------

	async telegramStatus() {
		await telegramReady;
		return telegramClient.getStatus();
	},

	async telegramSaveCredentials(apiId: number, apiHash: string) {
		telegramClient.saveApiCredentials(apiId, apiHash);
	},

	async telegramStartLogin(phoneNumber: string) {
		await telegramReady;
		await telegramClient.startLogin(phoneNumber);
	},

	async telegramVerifyCode(code: string) {
		return telegramClient.verifyCode(code);
	},

	async telegramVerifyPassword(password: string) {
		await telegramClient.verifyPassword(password);
	},

	async telegramLogout() {
		await telegramReady;
		await telegramClient.logout();
	},

	/** A message's media, a video's preview image, or a channel's avatar. Null when Telegram has none. */
	async telegramMedia(kind: 'media' | 'thumb' | 'avatar', channel: string, messageId: string | null) {
		await telegramReady;
		const buffer =
			kind === 'avatar'
				? await telegramClient.downloadChannelAvatar(channel)
				: kind === 'thumb'
					? await telegramClient.downloadMessageThumb(channel, messageId!)
					: await telegramClient.downloadMessageMedia(channel, messageId!);
		if (!buffer) return new WithTransfer<ArrayBuffer | null>(null, []);
		const out = ownBuffer(buffer);
		return new WithTransfer<ArrayBuffer | null>(out, [out]);
	},

	// ---------- heavy admin jobs ----------

	async deleteSource(sourceId: string) {
		return deleteSourceAndContent(sourceId);
	},

	async clearSourceContent(sourceId: string) {
		return clearSourceContent(sourceId);
	},

	async reissueSourceContent(sourceId: string) {
		return reissueSourceContent(sourceId);
	},

	async reissueArticle(articleId: string) {
		return reissueArticle(articleId);
	},

	async clearAllArticles() {
		return clearAllArticles();
	},

	async clearAllMedia() {
		return clearAllMedia();
	},

	async importBackup(zip: Uint8Array) {
		return applyImportZip(Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength));
	},

	// ---------- widgets: their poll side runs here, their routes on the API thread ----------

	/** A widget was just uploaded: load it here too and start its polling. */
	async widgetInstalled(id: string) {
		await widgetsReady;
		const row = installedWidgetsDb.getInstalled(id);
		if (!row) return false;
		const plugin = await loadUploadedWidget(id, row.codePath);
		if (plugin) startWidgetPolling(plugin);
		return !!plugin;
	},

	/** A widget is being deleted: stop its polling before its data goes. */
	async widgetRemoved(id: string) {
		await widgetsReady;
		stopWidgetPolling(id);
		loadedWidgets.delete(id);
	},

	/** Polls a widget now (it was just enabled), rather than after its next interval. */
	async widgetPollNow(id: string) {
		await widgetsReady;
		const plugin = loadedWidgets.get(id);
		if (!plugin?.poll) return;
		plugin.poll.run().catch((err) => logger.error(id, `Immediate poll failed: ${(err as Error).message}`));
	}
};

export type PipelineMethods = typeof methods;
