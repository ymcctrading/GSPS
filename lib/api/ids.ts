/** A row id from a URL: a UUID, or null so the route answers 404 rather than a database error. */
export function uuidOrNull(raw: string | undefined | null): string | null {
  return raw && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw.toLowerCase() : null;
}
