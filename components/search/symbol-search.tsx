"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { tickerHref } from "@/lib/routes";
import type { SymbolSearchResult } from "@/app/api/symbols/search/route";
import type { SiteSearchHit } from "@/lib/search/siteSearch";

/** One row of the dropdown: a stock, a glossary term or a School lesson. */
type Row = { kind: "symbol"; symbol: string; name: string } | SiteSearchHit;

const KIND_LABEL: Record<Row["kind"], string> = { symbol: "Stocks and funds", term: "Glossary", lesson: "School" };

/**
 * Header search: ticker or company name, and since 2026-12-08 the glossary's
 * terms and the School's lessons (`/api/search`, `lib/search/siteSearch.ts`).
 * -----------------------------------------------------------------------------
 * A novice searching "eli lilly" should land on LLY without ever needing to
 * know the ticker. Typing 3+ letters debounces a lookup against
 * /api/symbols/search (ticker prefix, then ticker substring, then company
 * name) and shows a dropdown of matches. Enter with no match selected still
 * navigates on the raw typed symbol, so a known ticker works with zero
 * network round trips and crypto pairs (not in the equity search index)
 * still resolve.
 */
const MIN_QUERY_LENGTH = 3;
const DEBOUNCE_MS = 200;

export function SymbolSearch() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Row[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cleanup only — the fetch itself is triggered from the input's onChange
  // (below), not from an effect body, so no setState happens synchronously
  // during render/commit.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  function onQueryChange(value: string) {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);

    const trimmed = value.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      setResults([]);
      setOpen(false);
      return;
    }

    debounceRef.current = setTimeout(() => {
      const q = encodeURIComponent(trimmed);
      // Each half fails quiet on its own: a ticker lookup that hiccups still
      // shows the glossary and lessons, and the other way round.
      const symbols = fetch(`/api/symbols/search?q=${q}`)
        .then((res) => res.json())
        .then((data: { results?: SymbolSearchResult[] }) =>
          (data.results ?? []).map<Row>((r) => ({ kind: "symbol", symbol: r.symbol, name: r.name })),
        )
        .catch(() => [] as Row[]);
      const site = fetch(`/api/search?q=${q}`)
        .then((res) => res.json())
        .then((data: { results?: SiteSearchHit[] }) => (data.results ?? []) as Row[])
        .catch(() => [] as Row[]);
      Promise.all([symbols, site]).then(([a, b]) => {
        setResults([...a, ...b]);
        setOpen(true);
        setActiveIndex(-1);
      });
    }, DEBOUNCE_MS);
  }

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  function go(symbol: string) {
    open_(tickerHref(symbol));
  }

  function open_(href: string) {
    setOpen(false);
    setQuery("");
    setResults([]);
    router.push(href);
  }

  function pick(row: Row) {
    if (row.kind === "symbol") go(row.symbol);
    else open_(row.href);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (results.length > 0) setActiveIndex((i) => (i + 1) % results.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (results.length > 0) setActiveIndex((i) => (i - 1 + results.length) % results.length);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const picked = activeIndex >= 0 ? results[activeIndex] : null;
      if (picked) {
        pick(picked);
        return;
      }
      const symbol = query.trim().toUpperCase();
      if (symbol) go(symbol);
    }
  }

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1 max-w-[9rem] sm:max-w-[14rem] lg:max-w-xs">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
        <input
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onFocus={() => results.length > 0 && setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search stocks, terms, lessons"
          aria-label="Search tickers, company names, glossary terms and lessons"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls="symbol-search-listbox"
          className="h-9 w-full rounded-lg border border-border bg-surface pl-8 pr-2 text-sm placeholder:text-muted focus-visible:outline-2 focus-visible:outline-accent"
        />
      </div>

      {open && results.length > 0 && (
        <ul
          id="symbol-search-listbox"
          role="listbox"
          className="absolute left-0 right-0 top-full z-50 mt-1 max-h-80 overflow-y-auto rounded-lg border border-border bg-surface py-1 shadow-lg"
        >
          {results.map((r, i) => {
            const heading = i === 0 || results[i - 1].kind !== r.kind ? KIND_LABEL[r.kind] : null;
            return (
              <li key={r.kind === "symbol" ? `s:${r.symbol}` : `${r.kind}:${r.href}`} role="option" aria-selected={i === activeIndex}>
                {heading && (
                  <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted" aria-hidden="true">
                    {heading}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => pick(r)}
                  onMouseEnter={() => setActiveIndex(i)}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${
                    i === activeIndex ? "bg-accent-soft text-accent" : "hover:bg-accent-soft"
                  }`}
                >
                  {r.kind === "symbol" ? (
                    <>
                      <span className="shrink-0 font-mono font-semibold">{r.symbol}</span>
                      <span className="min-w-0 truncate text-xs text-muted">{r.name}</span>
                    </>
                  ) : (
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{r.title}</span>
                      <span className="truncate text-xs text-muted">{r.detail}</span>
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
