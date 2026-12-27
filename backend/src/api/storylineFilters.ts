/**
 * Storyline filters: subjects the admin doesn't want as storylines (admin → Storyline filters). A
 * filter is a name ("Israel") with words attached to it ("Netanyahu", "Gaza"); the name and
 * the words all count the same.
 *
 * A storyline is hidden when its own name contains one of them, or when at least half of its
 * updates mention one in the headline or opening lines. Half, because a storyline about
 * something else often mentions the subject in passing once or twice.
 *
 * Applied when storylines are read, not when they're built, so a filter takes effect at once
 * and everything comes back when it's switched off. Articles stay in their columns either
 * way, and tracked events aren't filtered: those are on the board because the admin put them there.
 */
import type { MergedArticle, StorylineFilter } from '../storage/db/types.js';

const LEAD = 500;
const SHARE = 0.5;

/** Accents and case folded away, so "Erdogan" finds "Erdoğan". */
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase();

/**
 * Whole words only ("Iran" is not in "tirana"), plus plurals, possessives and, for words of
 * four letters or more, the usual endings for a people: Israel → Israeli, Gaza → Gazans,
 * Iran → Iranian. An emoji or other symbol matches anywhere.
 */
function termPattern(term: string): string {
	const t = fold(term);
	const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
	const start = /^[\p{L}\p{N}]/u.test(t) ? '(?<![\\p{L}\\p{N}])' : '';
	if (!/[\p{L}\p{N}]$/u.test(t)) return start + escaped;
	const people = /\p{L}{4}$/u.test(t) ? '(?:i|n|an|ian|ese)?' : '';
	return `${start}${escaped}${people}(?:'?s)?(?![\\p{L}\\p{N}])`;
}

/** Builds the test for a set of filters: true when a storyline with this name and these members is hidden. */
export function storylineFilter(filters: StorylineFilter[]): (tag: string, members: Pick<MergedArticle, 'title' | 'body'>[]) => boolean {
	const terms = filters.filter((f) => f.enabled).flatMap((f) => [f.name, ...f.words]);
	if (terms.length === 0) return () => false;
	const re = new RegExp(terms.map(termPattern).join('|'), 'u');
	return (tag, members) => {
		if (re.test(fold(tag))) return true;
		if (members.length === 0) return false;
		const hits = members.filter((m) => re.test(fold(`${m.title}\n${(m.body || '').replace(/https?:\/\/\S+/g, ' ').slice(0, LEAD)}`))).length;
		return hits / members.length >= SHARE;
	};
}
