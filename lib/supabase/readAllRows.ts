/**
 * Every row of a query, a page at a time. The data API answers at most 1,000
 * rows a request and says nothing when it stops there, so a read that can
 * pass that (open monitors ran to 4,361 on 2026-12-08) goes through this.
 * The caller orders the query by a unique column so pages don't overlap. A
 * failed page throws, so a partial read is never taken for the whole.
 * Assumes the project's API row cap (`max_rows`) is 1,000; lower it and this
 * stops after the first page. Engineering only (no market rule).
 */

export const ROW_PAGE = 1000;

export async function readAllRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += ROW_PAGE) {
    const { data, error } = await page(from, from + ROW_PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < ROW_PAGE) return out;
  }
}
