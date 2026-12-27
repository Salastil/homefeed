// Deleting or "clearing" a source shouldn't leave orphaned merged articles behind
// pointing at raw items that no longer exist — this is the one place that coordinates
// content_items, merged_articles, and media_assets together, since none of those three
// tables have a single FK chain connecting them all (see storage/db/index.ts schema
// comments: sources are copied into merged_articles.sources at publish time, not
// referenced live).

import * as contentItemsDb from './db/contentItems.js';
import * as articlesDb from './db/articles.js';
import * as sourcesDb from './db/sources.js';
import { inChunkedTransactions, inTransaction } from './db/index.js';
import { deleteMediaRowsForArticles, deleteMediaRowsForItems, removeMediaFiles, deleteAllMedia } from './media/index.js';
import { logger, feedOf } from './db/logs.js';

export interface ClearResult {
	itemsDeleted: number;
	articlesDeleted: number;
}

export interface ReissueResult {
	articlesDeleted: number;
	itemsRequeued: number;
}

/**
 * Removes every raw content item ingested from a source, plus any merged article that
 * was composed entirely from that source's items (so it doesn't linger on the site
 * pointing at deleted raw data). Articles that merged this source's coverage together
 * with other sources' are left alone — stripping just this source's contribution back
 * out of an already-published multi-source article isn't something the merge pipeline
 * supports undoing.
 */
export async function clearSourceContent(sourceId: string): Promise<ClearResult> {
	const ctx = feedOf(sourceId);
	const result = await clearInBatches(sourceId, false);
	logger.info('admin', `Cleared content for "${ctx.feed}": ${result.itemsDeleted} item(s), ${result.articlesDeleted} article(s)`, ctx);
	return result;
}

/** Deletes a source together with everything it ingested (DELETE /api/admin/sources/:id). */
export async function deleteSourceAndContent(sourceId: string): Promise<ClearResult> {
	// Looked up before the delete, while the source still has a name.
	const ctx = feedOf(sourceId);
	const result = await clearInBatches(sourceId, true);
	logger.info('admin', `Deleted source "${ctx.feed}": ${result.itemsDeleted} item(s), ${result.articlesDeleted} article(s)`, { feed: ctx.feed });
	return result;
}

/** Articles built only from these items - the ones a source's removal must take with it. */
function articlesOnlyFrom(itemIds: Set<string>): string[] {
	if (itemIds.size === 0) return [];
	return articlesDb
		.articleItemRefs()
		.filter((a) => a.itemIds.length > 0 && a.itemIds.every((id) => itemIds.has(id)))
		.map((a) => a.id);
}

/** Ids per statement group: a few hundred rows per transaction keeps each one well under its time budget. */
const GROUP = 50;
const groups = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / GROUP) }, (_, i) => list.slice(i * GROUP, (i + 1) * GROUP));

/**
 * Deletes a source's articles and items in short transactions (a big source is thousands of
 * rows: as one transaction it held the write lock for about a second, and the API thread's
 * writes wait that long - see inChunkedTransactions). The scheduler keeps running between
 * batches, so a last pass picks up whatever it did meanwhile - an item polled in, an article
 * published from one of these items - and, for a delete, removes the source itself. That pass
 * works out what's left and deletes it with no await in between, so nothing else in this
 * thread can slip in. Media files go once their rows are gone.
 */
async function clearInBatches(sourceId: string, deleteSource: boolean): Promise<ClearResult> {
	const itemIds = contentItemsDb.itemIdsForSource(sourceId);
	const articleIds = articlesOnlyFrom(new Set(itemIds));
	const files: string[] = [];
	await inChunkedTransactions(groups(articleIds), 4, (ids) => {
		files.push(...deleteMediaRowsForArticles(ids));
		articlesDb.deleteArticles(ids);
	});
	await inChunkedTransactions(groups(itemIds), 4, (ids) => {
		files.push(...deleteMediaRowsForItems(ids));
		contentItemsDb.deleteContentItems(ids);
	});

	const newItems = contentItemsDb.itemIdsForSource(sourceId);
	const lateArticles = articlesOnlyFrom(new Set([...itemIds, ...newItems]));
	inTransaction(() => {
		files.push(...deleteMediaRowsForArticles(lateArticles), ...deleteMediaRowsForItems(newItems));
		articlesDb.deleteArticles(lateArticles);
		contentItemsDb.deleteContentItemsForSource(sourceId);
		if (deleteSource) sourcesDb.deleteSource(sourceId);
	});
	removeMediaFiles(files);
	return { itemsDeleted: itemIds.length + newItems.length, articlesDeleted: articleIds.length + lateArticles.length };
}

/**
 * Deletes a source's already-published articles (and their media) so they can be
 * republished fresh through the current pipeline — unlike clearSourceContent, the raw
 * content_items are kept, since Twitter/RSS feeds don't reliably keep serving the same
 * historical items on the next poll. Reset cluster_id is what makes an item eligible
 * again: the next scheduler tick (poll or synthesis, within about a minute) picks it up
 * and re-publishes it exactly like a newly-ingested item.
 *
 * Same restriction as clearSourceContent: an article merged from this source's items
 * together with other sources' is left alone entirely (and its items stay clustered) —
 * there's no supported way to un-merge just one contributor's share back out of it.
 */
export async function reissueSourceContent(sourceId: string): Promise<ReissueResult> {
	const itemIds = new Set(contentItemsDb.itemIdsForSource(sourceId));
	const refs = articlesDb.articleItemRefs().filter((a) => a.itemIds.length > 0 && a.itemIds.every((id) => itemIds.has(id)));
	const articleIds = refs.map((a) => a.id);
	const requeue = [...new Set(refs.flatMap((a) => a.itemIds))];
	const files: string[] = [];
	// Each batch deletes its articles and requeues their items together, so a batch never
	// leaves an item clustered under an article that no longer exists.
	await inChunkedTransactions(groups(refs), 4, (batch) => {
		const ids = batch.map((a) => a.id);
		files.push(...deleteMediaRowsForArticles(ids));
		articlesDb.deleteArticles(ids);
		contentItemsDb.resetClusterForItems([...new Set(batch.flatMap((a) => a.itemIds))]);
	});
	removeMediaFiles(files);
	const ctx = feedOf(sourceId);
	logger.info('admin', `Reissuing content for "${ctx.feed}": ${articleIds.length} article(s) deleted, ${requeue.length} item(s) requeued`, ctx);
	return { articlesDeleted: articleIds.length, itemsRequeued: requeue.length };
}

/**
 * Deletes one specific article (and its media) and requeues every content item that
 * contributed to it — unlike reissueSourceContent, this works regardless of how many
 * different sources the article merged together, since it's scoped to the article
 * itself rather than "everything from source X". Exists for exactly the failure mode
 * synthesis.ts's assertNonEmpty guards against going forward: a bad synthesis call
 * that already made it into a published (garbage) article before that guard existed,
 * where the source-scoped reissue tools can't help because the article spans sources.
 * Returns null if the article doesn't exist.
 */
export function reissueArticle(articleId: string): ReissueResult | null {
	const article = articlesDb.getArticle(articleId);
	if (!article) return null;

	const itemIds = article.sources.map((s) => s.itemId);
	const files = inTransaction(() => {
		const paths = deleteMediaRowsForArticles([article.id]);
		articlesDb.deleteArticle(article.id);
		contentItemsDb.resetClusterForItems(itemIds);
		return paths;
	});
	removeMediaFiles(files);

	logger.info('admin', `Reissuing article ${articleId}: deleted, ${itemIds.length} item(s) requeued`);
	return { articlesDeleted: 1, itemsRequeued: itemIds.length };
}

/** Wipes every published article and its media, keeping raw ingested items intact so they can be re-synthesized fresh. */
export async function clearAllArticles(): Promise<number> {
	const ids = articlesDb.articleIds();
	const files: string[] = [];
	await inChunkedTransactions(groups(ids), 4, (batch) => {
		files.push(...deleteMediaRowsForArticles(batch));
		articlesDb.deleteArticles(batch);
	});
	removeMediaFiles(files);
	logger.info('admin', `Cleared all articles: ${ids.length} removed`);
	return ids.length;
}

/** Wipes every locally-stored media file (both candidate and published tiers). */
export function clearAllMedia(): number {
	const count = deleteAllMedia();
	logger.info('admin', `Cleared all media: ${count} file(s) removed`);
	return count;
}
