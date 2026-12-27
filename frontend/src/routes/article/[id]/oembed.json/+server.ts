import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getArticle } from '$lib/api';
import { embedOf } from '$lib/embed';

/**
 * oEmbed for an article link, discovered through the page's <link> tag. Discord takes the
 * site and source lines from here; the title, text and picture come from the page's Open
 * Graph tags. Fetched without a visitor's cookie, so a private article is a 404 here too.
 */
export const GET: RequestHandler = async ({ params, fetch, url }) => {
	const article = await getArticle(params.id, fetch).catch((err) => {
		if ((err as { status?: number }).status === 404) error(404, 'Article not found');
		throw err;
	});
	const { title, author } = embedOf(article);
	return json({
		version: '1.0',
		type: 'link',
		title,
		provider_name: 'Homefeed',
		provider_url: url.origin,
		...(author ? { author_name: author.name, ...(author.url ? { author_url: author.url } : {}) } : {})
	});
};
