/**
 * What a shared article link looks like in Discord and other chat apps: the values behind
 * the article page's Open Graph tags and its oEmbed document (article/[id]/oembed.json).
 */
import { authorOf, cleanPost, imageOf, isPost, paragraphs } from './text';
import type { MergedArticle } from './types';

const DESCRIPTION_MAX = 350;

export interface LinkEmbed {
	title: string;
	description: string;
	/** `large` is a picture from the item itself; otherwise it's the author's avatar, shown as a thumbnail. */
	image: { url: string; large: boolean } | null;
	/** The line above the title. Null for a post, whose title already is its author. */
	author: { name: string; url: string | null } | null;
}

/** Cut at a word boundary, by code point so an emoji is never split in half. */
function clip(text: string, max: number): string {
	const chars = [...text];
	if (chars.length <= max) return text;
	return chars.slice(0, max - 1).join('').replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '') + '…';
}

export function embedOf(a: MergedArticle): LinkEmbed {
	const source = a.sources[0];
	const item = { ...a, sourceName: source?.sourceName ?? '' };
	const picture = imageOf(item);
	if (isPost(a)) {
		const who = authorOf(item);
		return {
			title: (who.handle ? `${who.name} (${who.handle})` : who.name) || a.title,
			description: clip(cleanPost(a.body || a.title), DESCRIPTION_MAX),
			image: picture ? { url: picture.url, large: true } : who.avatar ? { url: who.avatar, large: false } : null,
			author: null
		};
	}
	return {
		title: a.title,
		description: clip(paragraphs(a.body).join(' ') || a.body.trim(), DESCRIPTION_MAX),
		image: picture ? { url: picture.url, large: true } : null,
		author: source ? { name: source.sourceName, url: source.link || null } : null
	};
}
