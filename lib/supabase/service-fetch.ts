/**
 * The `fetch` every service-key Supabase client uses. It asks once more when
 * the database refuses a request with "JWT issued at future".
 *
 * Supabase signs a short-lived token for the `sb_secret_...` key on its own
 * side, and now and then the database reads that token as signed a moment
 * ahead of its clock. The request is refused with 401 before it runs, so
 * sending it again can't repeat a write. The scheduled-call log shows it on
 * the evening report, the universe sweep and the hourly reaper since at least
 * 2026-12-13, and other calls in the same second went through. Only that
 * exact refusal is retried, and only once: any other error is returned as it
 * came. Owner's OK: 2026-12-30.
 */

const CLOCK_SKEW_MESSAGE = "JWT issued at future";

/** Token times are whole seconds, so waiting one lets the clocks agree. */
const RETRY_WAIT_MS = 1_000;

async function refusedForClockSkew(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    return (await response.clone().text()).includes(CLOCK_SKEW_MESSAGE);
  } catch {
    return false;
  }
}

export const serviceFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  // A streamed body is spent by the first try. Supabase sends strings.
  const resendable = !(input instanceof Request) && !(init?.body instanceof ReadableStream);
  if (!resendable || !(await refusedForClockSkew(response))) return response;
  const signal = init?.signal;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, RETRY_WAIT_MS);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });
  // The caller's own time limit ended the wait: hand back the refusal at once.
  if (signal?.aborted) return response;
  console.warn("[supabase] token read as issued in the future; asking once more");
  return fetch(input, init);
};
