/** A small in-memory stand-in for the Supabase query builder, enough for the webhook and API tests. */
type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

export function fakeDb(tables: Record<string, Row[]>) {
  const calls: { table: string; op: string; patch?: Row }[] = [];
  function from(table: string) {
    const filters: Filter[] = [];
    let op: "select" | "update" | "insert" | "delete" = "select";
    let patch: Row = {};
    let limitN = Infinity;
    let single = false;
    const q = {
      select: () => q,
      update: (p: Row) => ((op = "update"), (patch = p), q),
      delete: () => ((op = "delete"), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
      lte: (c: string, v: string) => (filters.push((r) => String(r[c]) <= v), q),
      gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), q),
      not: () => q,
      or: (expr: string) => {
        const parts = expr.split(",").map((p) => p.split("."));
        filters.push((r) =>
          parts.some(([c, o, ...rest]) => {
            const v = rest.join(".");
            if (o === "is" && v === "null") return (r[c] ?? null) === null;
            if (o === "lt") return r[c] !== null && r[c] !== undefined && String(r[c]) < v;
            return false;
          }),
        );
        return q;
      },
      order: () => q,
      limit: (n: number) => ((limitN = n), q),
      maybeSingle: () => ((single = true), q),
      single: () => ((single = true), q),
      then(resolve: (v: { data: unknown; error: null }) => unknown, reject?: (e: unknown) => unknown) {
        try {
          const rows = (tables[table] ??= []);
          const hit = rows.filter((r) => filters.every((f) => f(r))).slice(0, limitN);
          calls.push({ table, op, patch: op === "update" ? patch : undefined });
          if (op === "update") for (const r of hit) Object.assign(r, patch);
          if (op === "delete") tables[table] = rows.filter((r) => !hit.includes(r));
          const data = single ? (hit[0] ?? null) : hit.map((r) => ({ ...r }));
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        } catch (e) {
          return Promise.reject(e).then(resolve, reject);
        }
      },
    };
    return q;
  }
  return { client: { from } as never, tables, calls };
}
