/**
 * Removes anything that could be a credential from a provider's error text
 * before it is logged: a bearer token, a key in a query string, and any long
 * unbroken run of token characters holding a digit. A provider's error text is
 * never returned to a browser at all, redacted or not.
 */
export function redactCredentials(text: string): string {
  return text
    .replace(/bearer\s+[^"']+/gi, "Bearer [redacted]")
    .replace(/([?&](?:api_?key|key|token|secret)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}\b/g, "[redacted]");
}
