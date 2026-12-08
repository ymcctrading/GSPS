import Link from "next/link";
import { ArrowLeft } from "lucide-react";

const CODE = "block overflow-x-auto whitespace-pre rounded bg-surface px-3 py-2 font-mono text-xs";

const VERIFY = `// Node.js: check a webhook really came from GSPS
import { createHmac, timingSafeEqual } from "node:crypto";

function fromGsps(secret, rawBody, headers) {
  const ts = Number(headers["x-gsps-timestamp"]);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = "v1=" + createHmac("sha256", secret).update(ts + "." + rawBody).digest("hex");
  const given = String(headers["x-gsps-signature"] ?? "");
  return expected.length === given.length && timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}`;

/** The member's guide to the read-only API and webhooks (docs/API.md holds the same). */
export default function ApiGuidePage() {
  return (
    <div className="flex min-w-0 flex-col gap-4 text-sm sm:gap-6">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-muted hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" /> Settings
        </Link>
        <h1 className="mt-1 text-xl font-semibold sm:text-2xl">API guide</h1>
        <p className="text-muted">
          Read your own trade plans and alerts from a spreadsheet, a script or another app. The API only reads: it
          can&apos;t place, change or cancel anything.
        </p>
      </div>

      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">1. Make a token</h2>
        <p>
          In Settings, under API and webhooks, name a token and press Make a token. Copy it right away: it is shown
          once. Send it on every request as <code className="font-mono">Authorization: Bearer &lt;token&gt;</code>.
          Revoke it in the same place if it is ever exposed. Each token may make 120 requests a minute.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">2. Read your plans</h2>
        <code className={CODE}>{`GET /api/v1/plans?open=1&limit=50`}</code>
        <p>
          Newest first. <code className="font-mono">open=1</code> leaves out closed, expired and invalidated plans;{" "}
          <code className="font-mono">state=</code> picks one state; <code className="font-mono">limit</code> is 1 to
          200. Each plan has its symbol, direction, state, entry, stop, TP1, TP2, MTP, quantity, dollar risk, fill and
          close.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">3. Read your alerts</h2>
        <code className={CODE}>{`GET /api/v1/alerts?since=2026-12-08T14:30:00Z`}</code>
        <p>The same alerts your bell shows, newest first, with the symbol, kind, title, text and time.</p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">4. Get alerts pushed to you</h2>
        <p>
          Add an https address under Webhooks. Each new alert is sent there as a JSON POST{" "}
          <code className="font-mono">{`{ id, type: "alert", apiVersion, alert }`}</code>. Answer with any 2xx. A
          failed send is tried again after 1, 2, 5 and 10 minutes; an alert older than 30 minutes is not sent late.
          After 20 failures in a row the webhook turns itself off. Use Send test to check your receiver.
        </p>
        <p>
          Every send is signed. Check the <code className="font-mono">X-GSPS-Signature</code> header against the
          secret you were shown when you added the address:
        </p>
        <code className={CODE}>{VERIFY}</code>
      </section>
    </div>
  );
}
