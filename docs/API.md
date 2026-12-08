# Read-only API and webhooks

Members read their own trade plans and alerts from their own tools, and have
alerts sent to an https address. The API only reads; nothing here places,
changes or cancels a trade. The member's guide is the page at
`/settings/api` (`app/(app)/settings/api/page.tsx`); this file is the
engineering record.

## Pieces

| Piece | Where |
|---|---|
| Tables | `api_tokens`, `webhook_endpoints`, `webhook_outbox` (migration 0162) |
| Token format and checks | `lib/api/tokenFormat.ts`, `lib/api/tokens.ts` |
| Request auth and shapes | `lib/api/v1.ts` |
| Reads | `GET /api/v1/plans`, `GET /api/v1/alerts` |
| Member settings | `/api/settings/api-tokens`, `/api/settings/webhooks` (+ `/:id`, `/:id/test`), `components/settings/api-access-settings.tsx` |
| Delivery | trigger `in_app_notifications_webhook_enqueue` → `/api/webhooks/dispatch` → `lib/webhooks/dispatch.ts` |
| Address guard | `lib/webhooks/urlGuard.ts` (checked when saved and on the dialled address) |
| Signatures | `lib/webhooks/sign.ts` |

## Rules

- **Tokens:** `gsps_<12-char id>_<43-char secret>`; only the secret's SHA-256
  is stored. Shown once. Up to 5 unrevoked per member. Revoking keeps the
  row. Rate limit: the `api` bucket (120 a minute) keyed by the token's id
  (`proxy.ts`). Making or revoking one draws on the `credential` bucket.
- **Reads** select named columns only: a plan's levels, state, quantity,
  dollar risk, fill and close, and the dated strategy label; never regime,
  alignment or any score detail. Alerts are the bell's own rows.
- **Webhooks:** https on port 443, no credentials in the address, no private,
  loopback, link-local or metadata address (refused again at connect time),
  no redirects followed. Up to 3 active per member. The signing secret is
  stored encrypted (`lib/crypto.ts`) and shown once.
- **What is sent:** exactly the alerts the bell shows, because the trigger
  reads `in_app_notifications`. Study-only and held alerts never reach the
  bell, so they never reach a webhook. The bell's writers run the freshness
  contract; the webhook adds a 30-minute age cap and never sends late.
- **Retries:** after 1, 2, 5 and 10 minutes; the fifth failure gives the
  alert up. 20 failures in a row turn the endpoint off with a reason the
  member sees.
- **Cost:** a member with no webhook costs one indexed lookup per bell insert
  and no call. The safety net (`gsps-webhook-safety-net`, every 15 minutes,
  9:00 to 23:59 UTC weekdays) calls the app only while a delivery is due.

## Payload

```json
{ "id": "<alert id>", "type": "alert", "apiVersion": "v1",
  "alert": { "id": "...", "symbol": "AAPL", "kind": "Execute", "title": "...", "body": "...", "createdAt": "..." } }
```

Headers: `X-GSPS-Delivery`, `X-GSPS-Timestamp` (unix seconds),
`X-GSPS-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`.

## Open for the owner

Which tiers get the API and webhooks. Built for every account for now (a read
of the member's own rows costs nothing, and deliveries are capped); a tier
gate is one check in the two settings POST routes.
