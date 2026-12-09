# Webhooks

TraceFolio can send signed **Standard Webhooks** HTTP `POST` notifications whenever artifacts or
comments change, so external routers, issue trackers, knowledge bases, or scripts can react without
polling.

Webhooks are configured by instance admins under **Settings → Webhooks** (`/webhooks`) or through the
admin HTTP API (`/api/webhooks`).

## Request format & signing

Every delivery is an `HTTP POST` with `Content-Type: application/json; charset=utf-8` and these headers:

| Header | Meaning |
|---|---|
| `User-Agent` | `TraceFolio/<version>` |
| `webhook-id` | Stable event ID (`evt_...`), identical across retries for idempotency |
| `webhook-timestamp` | Unix timestamp (seconds) of this delivery attempt |
| `webhook-signature` | `v1,<base64(HMAC-SHA256(secretBytes, "${webhook-id}.${webhook-timestamp}.${rawBody}"))>` |
| `X-Webhook-Event` | Event type name (for header-based routing) |

Signing secrets start with `whsec_` followed by 32 base64-encoded random bytes. Decode the part after
`whsec_` from base64 to obtain the HMAC key, verify `webhook-signature`, and reject timestamps outside
your replay window (for example, ±5 minutes).

Each request body uses the same JSON envelope:

```json
{
  "id": "evt_...",
  "source": "tracefolio",
  "type": "artifact.version_created",
  "timestamp": "2026-12-09T16:30:00.000Z",
  "instance": "https://folio.example.com",
  "data": {}
}
```

## Events

Subscribe to specific events or `"*"` for all of them:

| Event | When it fires | Key `data` fields |
|---|---|---|
| `artifact.created` | First version of an artifact is published | `artifactId`, `title`, `type`, `owner`, `author`, `version`, `label`, `url` |
| `artifact.version_created` | A newer version is published | `artifactId`, `title`, `type`, `owner`, `author`, `version`, `label`, `url` |
| `artifact.trashed` | An artifact is moved to the trash | `artifactId`, `title`, `by`, `url` |
| `artifact.restored` | An artifact is restored from the trash | `artifactId`, `title`, `by`, `url` |
| `comment.created` | A comment thread or reply is posted | `artifactId`, `artifactTitle`, `threadId`, `threadNumber`, `commentId`, `version`, `author`, `text`, `waiting`, `anchor`, `url` |
| `comment.waiting` | A thread enters "Waiting for an agent" | Same fields as `comment.created` |
| `comment.resolved` | A thread is resolved | `artifactId`, `artifactTitle`, `threadId`, `threadNumber`, `by`, `url` |
| `comment.reopened` | A resolved thread is reopened | `artifactId`, `artifactTitle`, `threadId`, `threadNumber`, `by`, `url` |
| `webhook.test` | Admin clicks **Test** (or `POST /api/webhooks/:id/test`) | `webhookId`, `webhookName`, `sentBy` |

Payloads intentionally carry metadata and links rather than full HTML blobs. A consumer that wants an
artifact's Markdown or source files should fetch `GET /api/artifacts/:id/export?format=md` using a
dedicated least-privilege agent token, so TraceFolio's sharing rules continue to gate what it can read.

## Retries & network safety

- **Durable outbox:** events are written to SQLite when the change commits and delivered asynchronously
  so slow receivers never block publishes or comments.
- **Retries:** up to 5 attempts (`0s`, `+10s`, `+1m`, `+5m`, `+30m`), 10-second timeout per attempt.
  `2xx` succeeds; `408`, `429`, `5xx`, and network errors retry; `3xx` redirects are refused and other
  `4xx` responses fail immediately.
- **Local-network protection:** by default, TraceFolio rejects loopback, private IPv4/IPv6, link-local,
  CGNAT, and `.local`/`.lan`/`.internal` destinations both at save time and after DNS resolution. Set
  `FOLIO_WEBHOOK_ALLOW_LOCAL=1` when delivering to a local webhook router on the same machine or LAN.
