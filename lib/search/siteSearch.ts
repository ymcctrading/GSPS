/**
 * Site search beyond tickers: the School's lessons and the glossary's terms,
 * so a member who types "trailing stop" or "short" in the header lands on the
 * lesson or the definition (owner's backlog, 2026-12-07: "search and
 * filtering"). Pure; the route (`app/api/search/route.ts`) passes it the
 * lessons and the glossary entries.
 *
 * Ranking is an engineering choice, labelled: every word of the query must
 * appear somewhere in the entry; a match in the title (or term) ranks above
 * a match only in the body, and a title that starts with the query ranks
 * first. Ties keep the source order (the curriculum's order, the glossary's
 * order), so lessons come out in the order the School teaches them.
 *
 * Design basis: (1) the method: not applicable, this is navigation; (2)
 * cycles: no periodicity claim; (3) Correspondence: one box finds the stock,
 * the lesson that teaches a word and the word itself. Creation: the ticker
 * search and the School's index are a mixture apart; joined, a word on a card
 * leads to the lesson that teaches it.
 */

export interface SiteSearchLesson {
  id: string;
  title: string;
  objectives: readonly string[];
}

export interface SiteSearchTerm {
  term: string;
  plain: string;
}

export interface SiteSearchHit {
  kind: "lesson" | "term";
  title: string;
  /** A short line under the title. */
  detail: string;
  href: string;
}

export const SITE_SEARCH_MIN_QUERY = 3;
export const SITE_SEARCH_LIMIT = 5;

function words(q: string): string[] {
  return q
    .toLowerCase()
    .split(/[^a-z0-9%:]+/)
    .filter((w) => w.length > 0);
}

/** 3 = title starts with the query, 2 = every word in the title, 1 = every word somewhere, 0 = no match. */
function rank(title: string, body: string, query: string): number {
  const ws = words(query);
  if (ws.length === 0) return 0;
  const t = title.toLowerCase();
  const all = `${t} ${body.toLowerCase()}`;
  if (!ws.every((w) => all.includes(w))) return 0;
  if (t.startsWith(query.trim().toLowerCase())) return 3;
  if (ws.every((w) => t.includes(w))) return 2;
  return 1;
}

function best<T>(items: readonly T[], score: (x: T) => number, limit: number): T[] {
  return items
    .map((x, i) => ({ x, i, s: score(x) }))
    .filter((e) => e.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map((e) => e.x);
}

function firstSentence(text: string, max = 120): string {
  const s = text.split(/(?<=[.!?])\s/)[0] ?? text;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export function searchSite(
  query: string,
  lessons: readonly SiteSearchLesson[],
  terms: readonly SiteSearchTerm[],
  slugOf: (term: string) => string,
  limit = SITE_SEARCH_LIMIT,
): SiteSearchHit[] {
  const q = query.trim();
  if (q.length < SITE_SEARCH_MIN_QUERY) return [];
  const lessonHits = best(lessons, (l) => rank(l.title, l.objectives.join(" "), q), limit).map<SiteSearchHit>((l) => ({
    kind: "lesson",
    title: l.title,
    detail: firstSentence(l.objectives[0] ?? ""),
    href: `/school/lesson/${l.id}`,
  }));
  const termHits = best(terms, (t) => rank(t.term, t.plain, q), limit).map<SiteSearchHit>((t) => ({
    kind: "term",
    title: t.term,
    detail: firstSentence(t.plain),
    href: `/glossary#${slugOf(t.term)}`,
  }));
  return [...termHits, ...lessonHits];
}
