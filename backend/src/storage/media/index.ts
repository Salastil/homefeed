import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { logger } from '../db/logs.js';

const MEDIA_DIR = process.env.MEDIA_DIR || './data/media';
fs.mkdirSync(MEDIA_DIR, { recursive: true });

export interface StoredMedia {
	id: string;
	localPath: string;
	servedPath: string; // what the API returns to the frontend
	sizeBytes: number;
}

/**
 * Downloads and locally hosts an image (or other media) rather than hotlinking the
 * original — see the retention design doc. `tier` is 'candidate' for raw source
 * images (pruned with raw-item retention) or 'published' for an article's chosen
 * image (kept for the article's own retention lifetime, independent of the source).
 */
export async function downloadAndStore(
	sourceUrl: string,
	tier: 'candidate' | 'published',
	refs: { contentItemId?: string; articleId?: string }
): Promise<StoredMedia | null> {
	try {
		const res = await fetch(sourceUrl, { signal: AbortSignal.timeout(10_000) });
		if (!res.ok) return null;
		const buffer = Buffer.from(await res.arrayBuffer());
		const ext = guessExtension(res.headers.get('content-type') ?? '', sourceUrl);
		return storeMediaBuffer(buffer, ext, sourceUrl, tier, refs);
	} catch (err) {
		logger.error('media', `Failed to download ${sourceUrl}: ${(err as Error).message}`);
		return null;
	}
}

/**
 * Writes an already-downloaded buffer to disk and records it in media_assets — the
 * common tail of downloadAndStore, extracted so the Telegram adapter (which downloads
 * media itself via the authenticated GramJS session rather than a plain fetch()) can
 * reuse the same storage/bookkeeping logic.
 */
export function storeMediaBuffer(
	buffer: Buffer,
	ext: string,
	sourceUrl: string,
	tier: 'candidate' | 'published',
	refs: { contentItemId?: string; articleId?: string }
): StoredMedia {
	const id = randomUUID();
	const filename = `${id}${ext}`;
	const localPath = path.join(MEDIA_DIR, filename);
	fs.writeFileSync(localPath, buffer);

	db.prepare(
		`INSERT INTO media_assets (id, source_url, local_path, size_bytes, downloaded_at, tier, content_item_id, article_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	).run(id, sourceUrl, localPath, buffer.length, new Date().toISOString(), tier, refs.contentItemId ?? null, refs.articleId ?? null);

	return { id, localPath, servedPath: `/media/${filename}`, sizeBytes: buffer.length };
}


/** Promotes a candidate-tier asset to published-tier so raw-item retention can no longer prune it. */
export function promoteToPublished(mediaId: string, articleId: string) {
	db.prepare("UPDATE media_assets SET tier = 'published', article_id = ? WHERE id = ?").run(articleId, mediaId);
}

export function totalStorageBytes(): number {
	const row = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) as total FROM media_assets').get() as { total: number };
	return row.total;
}

/** Bytes of media one article owns (indexed by article_id, so cheap per article). */
export function articleMediaBytes(articleId: string): number {
	const row = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) as total FROM media_assets WHERE article_id = ?').get(articleId) as { total: number };
	return row.total;
}

/**
 * Bytes belonging to assets some still-existing article owns — i.e. the only bytes the
 * storage cap's FIFO pass can actually reclaim. Everything else (candidate-tier media
 * awaiting its own age sweep, or assets attached to nothing) stays put no matter how
 * many articles get deleted, which is what makes a cap set below that floor impossible
 * to satisfy rather than merely expensive — see enforceStorageCap.
 */
export function articleAttachedBytes(): number {
	const row = db
		.prepare('SELECT COALESCE(SUM(size_bytes), 0) as total FROM media_assets WHERE article_id IN (SELECT id FROM merged_articles)')
		.get() as { total: number };
	return row.total;
}

/**
 * Drops assets pointing at an article that no longer exists. Deleting an article is a
 * plain DELETE on merged_articles (there's no FK chain to media_assets — see
 * contentCascade.ts), so anything that removed an article without also calling
 * deleteMediaByArticleId left its media behind, counting against the storage cap
 * forever. Reclaiming those costs no published content, so the cap sweep does it first.
 */
export function deleteOrphanedMedia(): { count: number; bytes: number } {
	const rows = db
		.prepare(
			'SELECT id, local_path, size_bytes FROM media_assets WHERE article_id IS NOT NULL AND article_id NOT IN (SELECT id FROM merged_articles)'
		)
		.all() as { id: string; local_path: string; size_bytes: number }[];
	if (rows.length === 0) return { count: 0, bytes: 0 };
	deleteRows(rows);
	db.prepare('DELETE FROM media_assets WHERE article_id IS NOT NULL AND article_id NOT IN (SELECT id FROM merged_articles)').run();
	return { count: rows.length, bytes: rows.reduce((sum, r) => sum + r.size_bytes, 0) };
}

export function deleteCandidateMediaOlderThan(days: number): number {
	const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
	const rows = db
		.prepare("SELECT id, local_path FROM media_assets WHERE tier = 'candidate' AND downloaded_at < ?")
		.all(cutoff) as { id: string; local_path: string }[];
	for (const row of rows) {
		fs.rm(row.local_path, () => {});
	}
	db.prepare("DELETE FROM media_assets WHERE tier = 'candidate' AND downloaded_at < ?").run(cutoff);
	return rows.length;
}

function deleteRows(rows: { id: string; local_path: string }[]) {
	for (const row of rows) fs.rm(row.local_path, () => {});
	return rows.length;
}

/**
 * Removes the media rows of many articles and returns their files' paths, for the caller to
 * delete once its transaction has committed (so a rolled-back delete never loses files).
 */
export function deleteMediaRowsForArticles(articleIds: string[]): string[] {
	const paths: string[] = [];
	for (let i = 0; i < articleIds.length; i += 500) {
		const chunk = articleIds.slice(i, i + 500);
		const marks = chunk.map(() => '?').join(',');
		const rows = db.prepare(`SELECT local_path FROM media_assets WHERE article_id IN (${marks})`).all(...chunk) as { local_path: string }[];
		paths.push(...rows.map((r) => r.local_path));
		db.prepare(`DELETE FROM media_assets WHERE article_id IN (${marks})`).run(...chunk);
	}
	return paths;
}

/** Same as deleteMediaRowsForArticles, for raw content items. */
export function deleteMediaRowsForItems(itemIds: string[]): string[] {
	const paths: string[] = [];
	for (let i = 0; i < itemIds.length; i += 500) {
		const chunk = itemIds.slice(i, i + 500);
		const marks = chunk.map(() => '?').join(',');
		const rows = db.prepare(`SELECT local_path FROM media_assets WHERE content_item_id IN (${marks})`).all(...chunk) as { local_path: string }[];
		paths.push(...rows.map((r) => r.local_path));
		db.prepare(`DELETE FROM media_assets WHERE content_item_id IN (${marks})`).run(...chunk);
	}
	return paths;
}

/** Deletes media files in the background, after the rows that pointed at them are gone. */
export function removeMediaFiles(paths: string[]) {
	for (const p of paths) fs.rm(p, () => {});
}

export function deleteMediaByArticleId(articleId: string): number {
	const rows = db.prepare('SELECT id, local_path FROM media_assets WHERE article_id = ?').all(articleId) as {
		id: string;
		local_path: string;
	}[];
	const count = deleteRows(rows);
	db.prepare('DELETE FROM media_assets WHERE article_id = ?').run(articleId);
	return count;
}

export function deleteMediaByContentItemIds(contentItemIds: string[]): number {
	if (contentItemIds.length === 0) return 0;
	const placeholders = contentItemIds.map(() => '?').join(',');
	const rows = db
		.prepare(`SELECT id, local_path FROM media_assets WHERE content_item_id IN (${placeholders})`)
		.all(...contentItemIds) as { id: string; local_path: string }[];
	const count = deleteRows(rows);
	db.prepare(`DELETE FROM media_assets WHERE content_item_id IN (${placeholders})`).run(...contentItemIds);
	return count;
}

export function deleteAllMedia(): number {
	const rows = db.prepare('SELECT id, local_path FROM media_assets').all() as { id: string; local_path: string }[];
	const count = deleteRows(rows);
	db.prepare('DELETE FROM media_assets').run();
	return count;
}

function guessExtension(contentType: string, url: string): string {
	if (contentType.includes('jpeg')) return '.jpg';
	if (contentType.includes('png')) return '.png';
	if (contentType.includes('webp')) return '.webp';
	if (contentType.includes('gif')) return '.gif';
	const match = url.match(/\.(jpg|jpeg|png|webp|gif)(\?|$)/i);
	return match ? `.${match[1].toLowerCase()}` : '.jpg';
}
