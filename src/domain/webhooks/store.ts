// SQLite persistence for outbound webhooks and their durable delivery outbox.
import type { Database } from "bun:sqlite";
import type { DeliveryStatus, EventSubscription } from "./types";

export type WebhookRow = {
  id: string;
  name: string;
  url: string;
  events: string;
  secret_enc: string;
  secret_hint: string;
  enabled: number;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export type DeliveryRow = {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: string;
  payload: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_status: number | null;
  last_error: string | null;
  last_latency_ms: number | null;
  created_at: string;
  delivered_at: string | null;
};

export type DueDeliveryRow = DeliveryRow & {
  webhook_url: string;
  webhook_secret_enc: string;
  webhook_enabled: number;
};

export function countWebhooks(db: Database): number {
  return (db.query("SELECT count(*) AS n FROM webhooks").get() as { n: number }).n;
}

export function allWebhooks(db: Database): WebhookRow[] {
  return db.query("SELECT * FROM webhooks ORDER BY created_at ASC, id ASC").all() as WebhookRow[];
}

export function webhookById(db: Database, id: string): WebhookRow | null {
  return db.query("SELECT * FROM webhooks WHERE id = ?").get(id) as WebhookRow | null;
}

export function webhookByName(db: Database, name: string): WebhookRow | null {
  return db.query("SELECT * FROM webhooks WHERE lower(name) = lower(?)").get(name) as WebhookRow | null;
}

export function insertWebhook(db: Database, row: WebhookRow): void {
  db.query(
    `INSERT INTO webhooks (id, name, url, events, secret_enc, secret_hint, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.name, row.url, row.events, row.secret_enc, row.secret_hint, row.enabled, row.created_by, row.created_at, row.updated_at);
}

export function saveWebhook(
  db: Database,
  id: string,
  fields: { name: string; url: string; events: string; enabled: number; updatedAt: string },
): void {
  db.query("UPDATE webhooks SET name = ?, url = ?, events = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
    fields.name, fields.url, fields.events, fields.enabled, fields.updatedAt, id,
  );
}

export function saveWebhookSecret(
  db: Database,
  id: string,
  secretEnc: string,
  secretHint: string,
  updatedAt: string,
): void {
  db.query("UPDATE webhooks SET secret_enc = ?, secret_hint = ?, updated_at = ? WHERE id = ?").run(
    secretEnc, secretHint, updatedAt, id,
  );
}

export function removeWebhookRow(db: Database, id: string): boolean {
  return db.query("DELETE FROM webhooks WHERE id = ?").run(id).changes > 0;
}

export function enabledWebhooks(db: Database): WebhookRow[] {
  return db.query("SELECT * FROM webhooks WHERE enabled = 1 ORDER BY created_at ASC, id ASC").all() as WebhookRow[];
}

export function insertDelivery(
  db: Database,
  row: Pick<DeliveryRow, "id" | "webhook_id" | "event_id" | "event_type" | "payload" | "next_attempt_at" | "created_at">,
): void {
  db.query(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
  ).run(row.id, row.webhook_id, row.event_id, row.event_type, row.payload, row.next_attempt_at, row.created_at);
}

export function latestDeliveryByWebhook(db: Database): Map<string, DeliveryRow> {
  const rows = db.query(
    `SELECT d.* FROM webhook_deliveries d
     INNER JOIN (
       SELECT webhook_id, MAX(rowid) AS max_rowid FROM webhook_deliveries GROUP BY webhook_id
     ) latest ON d.rowid = latest.max_rowid`,
  ).all() as DeliveryRow[];
  return new Map(rows.map((r) => [r.webhook_id, r]));
}

export function deliveriesForWebhook(db: Database, webhookId: string, limit: number): DeliveryRow[] {
  return db.query(
    "SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(webhookId, limit) as DeliveryRow[];
}

export function dueDeliveries(db: Database, nowIso: string, limit: number): DueDeliveryRow[] {
  return db.query(
    `SELECT d.*, w.url AS webhook_url, w.secret_enc AS webhook_secret_enc, w.enabled AS webhook_enabled
     FROM webhook_deliveries d
     JOIN webhooks w ON w.id = d.webhook_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= ?
     ORDER BY d.next_attempt_at ASC, d.rowid ASC
     LIMIT ?`,
  ).all(nowIso, limit) as DueDeliveryRow[];
}

export function markDeliveryDelivered(
  db: Database,
  id: string,
  attempts: number,
  httpStatus: number,
  latencyMs: number,
  deliveredAt: string,
): void {
  db.query(
    `UPDATE webhook_deliveries
     SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, last_latency_ms = ?, delivered_at = ?
     WHERE id = ?`,
  ).run(attempts, httpStatus, latencyMs, deliveredAt, id);
}

export function markDeliveryRetry(
  db: Database,
  id: string,
  attempts: number,
  nextAttemptAt: string,
  httpStatus: number | null,
  error: string,
  latencyMs: number | null,
): void {
  db.query(
    `UPDATE webhook_deliveries
     SET status = 'pending', attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?, last_latency_ms = ?
     WHERE id = ?`,
  ).run(attempts, nextAttemptAt, httpStatus, error, latencyMs, id);
}

export function markDeliveryFailed(
  db: Database,
  id: string,
  attempts: number,
  httpStatus: number | null,
  error: string,
  latencyMs: number | null,
): void {
  db.query(
    `UPDATE webhook_deliveries
     SET status = 'failed', attempts = ?, last_status = ?, last_error = ?, last_latency_ms = ?
     WHERE id = ?`,
  ).run(attempts, httpStatus, error, latencyMs, id);
}

// Keep newest `keep` completed/failed deliveries per webhook; pending rows are never pruned.
export function pruneDeliveries(db: Database, webhookId: string, keep: number): void {
  db.query(
    `DELETE FROM webhook_deliveries
     WHERE webhook_id = ? AND status != 'pending' AND rowid NOT IN (
       SELECT rowid FROM webhook_deliveries WHERE webhook_id = ? AND status != 'pending' ORDER BY created_at DESC, rowid DESC LIMIT ?
     )`,
  ).run(webhookId, webhookId, keep);
}

export function parseStoredEvents(raw: string): EventSubscription[] {
  return JSON.parse(raw) as EventSubscription[];
}
