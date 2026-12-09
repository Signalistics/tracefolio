// Domain: outbound Standard Webhooks configuration, event outbox enqueuing, and delivery history.
// Plain values in and out; HTTP routing and background network delivery live outside this module.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { newId } from "../ids";
import { decryptKey, encryptKey } from "../models/crypto";
import { WebhookError } from "./errors";
import { generateWebhookSecret, secretHint } from "./signing";
import {
  allWebhooks, countWebhooks, deliveriesForWebhook, enabledWebhooks, insertDelivery, insertWebhook,
  latestDeliveryByWebhook, parseStoredEvents, removeWebhookRow, saveWebhook, saveWebhookSecret, webhookById,
  webhookByName, type DeliveryRow, type WebhookRow,
} from "./store";
import {
  SUBSCRIBABLE_EVENTS, type CreateWebhookInput, type DeliveryView, type EventSubscription, type SubscribableEvent,
  type UpdateWebhookInput, type WebhookEnvelope, type WebhookEventType, type WebhookView,
} from "./types";
import { checkedWebhookUrl } from "./url";

export { WebhookError, type WebhookErrorCode } from "./errors";
export { SUBSCRIBABLE_EVENTS } from "./types";
export type {
  CreateWebhookInput, DeliveryStatus, DeliveryView, EventSubscription, SubscribableEvent, UpdateWebhookInput,
  WebhookEnvelope, WebhookEventType, WebhookView,
} from "./types";

export const WEBHOOK_LIMITS = { maxWebhooks: 50, maxNameLen: 80, maxDeliveriesListed: 100 };

const ALLOWED_SUBSCRIPTIONS = new Set<string>(["*", ...SUBSCRIBABLE_EVENTS]);
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// In-process wake listeners so the delivery worker wakes immediately after an event commits.
const wakeListeners = new Set<() => void>();

export function onWebhookQueued(fn: () => void): () => void {
  wakeListeners.add(fn);
  return () => {
    wakeListeners.delete(fn);
  };
}

export function notifyWebhooks(): void {
  for (const fn of [...wakeListeners]) {
    try {
      fn();
    } catch (err) {
      console.error("webhook wake listener failed:", err);
    }
  }
}

function checkedName(raw: unknown): string {
  if (typeof raw !== "string") throw new WebhookError("bad_request", "a webhook name must be text");
  const name = raw.trim();
  if (name === "" || name.length > WEBHOOK_LIMITS.maxNameLen || CONTROL_CHARS.test(name)) {
    throw new WebhookError("bad_request", `a webhook name must be 1 to ${WEBHOOK_LIMITS.maxNameLen} characters with no control characters`);
  }
  return name;
}

function checkedEvents(raw: unknown): EventSubscription[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new WebhookError("bad_request", "pick at least one event (or \"*\") for the webhook");
  }
  const seen = new Set<EventSubscription>();
  for (const item of raw) {
    if (typeof item !== "string" || !ALLOWED_SUBSCRIPTIONS.has(item)) {
      throw new WebhookError("bad_request", `unknown webhook event: ${JSON.stringify(item)}`);
    }
    seen.add(item as EventSubscription);
  }
  return seen.has("*") ? ["*"] : [...seen];
}

function checkedEnabled(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") throw new WebhookError("bad_request", "enabled must be true or false");
  return raw;
}

function webhookView(row: WebhookRow, last: DeliveryRow | null): WebhookView {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: parseStoredEvents(row.events),
    secretHint: row.secret_hint,
    enabled: row.enabled === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDelivery: last === null
      ? null
      : {
          status: last.status,
          eventType: last.event_type,
          httpStatus: last.last_status,
          error: last.last_error,
          at: last.delivered_at ?? last.created_at,
        },
  };
}

function deliveryView(row: DeliveryRow): DeliveryView {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastLatencyMs: row.last_latency_ms,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

export function decryptWebhookSecret(cfg: Pick<Config, "modelSecret">, webhookId: string, secretEnc: string): string {
  try {
    return decryptKey(cfg.modelSecret, secretEnc, `webhook:${webhookId}`);
  } catch {
    throw new WebhookError("secret_unreadable", "the webhook signing secret cannot be read (the key file changed or was lost): rotate the secret");
  }
}

export function listWebhooks(db: Database, cfg: Pick<Config, "webhookAllowLocal">): {
  webhooks: WebhookView[];
  events: readonly SubscribableEvent[];
  allowLocal: boolean;
} {
  const latest = latestDeliveryByWebhook(db);
  return {
    webhooks: allWebhooks(db).map((row) => webhookView(row, latest.get(row.id) ?? null)),
    events: SUBSCRIBABLE_EVENTS,
    allowLocal: cfg.webhookAllowLocal,
  };
}

export function createWebhook(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "webhookAllowLocal">,
  input: CreateWebhookInput,
  createdBy: string,
): { webhook: WebhookView; secret: string } {
  const name = checkedName(input.name);
  const url = checkedWebhookUrl(input.url, cfg.webhookAllowLocal);
  const events = checkedEvents(input.events);
  const enabled = checkedEnabled(input.enabled, true);

  if (countWebhooks(db) >= WEBHOOK_LIMITS.maxWebhooks) {
    throw new WebhookError("limit", `at most ${WEBHOOK_LIMITS.maxWebhooks} webhooks may be configured`);
  }
  if (webhookByName(db, name) !== null) {
    throw new WebhookError("conflict", `a webhook named "${name}" already exists`);
  }

  const id = newId();
  const secret = generateWebhookSecret();
  const hint = secretHint(secret);
  const enc = encryptKey(cfg.modelSecret, secret, `webhook:${id}`);
  const now = new Date().toISOString();
  const row: WebhookRow = {
    id,
    name,
    url,
    events: JSON.stringify(events),
    secret_enc: enc,
    secret_hint: hint,
    enabled: enabled ? 1 : 0,
    created_by: createdBy,
    created_at: now,
    updated_at: now,
  };
  try {
    insertWebhook(db, row);
  } catch (err) {
    if (err instanceof Error && err.message.includes("UNIQUE")) {
      throw new WebhookError("conflict", `a webhook named "${name}" already exists`);
    }
    throw err;
  }
  return { webhook: webhookView(row, null), secret };
}

export function updateWebhook(
  db: Database,
  cfg: Pick<Config, "webhookAllowLocal">,
  id: string,
  patch: UpdateWebhookInput,
): WebhookView {
  const existing = webhookById(db, id);
  if (existing === null) throw new WebhookError("not_found", "no such webhook");
  if (patch.name === undefined && patch.url === undefined && patch.events === undefined && patch.enabled === undefined) {
    throw new WebhookError("bad_request", "say what to change: name, url, events or enabled");
  }
  const name = patch.name === undefined ? existing.name : checkedName(patch.name);
  const url = patch.url === undefined ? existing.url : checkedWebhookUrl(patch.url, cfg.webhookAllowLocal);
  const events = patch.events === undefined ? parseStoredEvents(existing.events) : checkedEvents(patch.events);
  const enabled = checkedEnabled(patch.enabled, existing.enabled === 1);

  const clash = webhookByName(db, name);
  if (clash !== null && clash.id !== id) {
    throw new WebhookError("conflict", `a webhook named "${name}" already exists`);
  }
  const now = new Date().toISOString();
  saveWebhook(db, id, { name, url, events: JSON.stringify(events), enabled: enabled ? 1 : 0, updatedAt: now });
  const updated = webhookById(db, id)!;
  const last = deliveriesForWebhook(db, id, 1)[0] ?? null;
  return webhookView(updated, last);
}

export function rotateWebhookSecret(
  db: Database,
  cfg: Pick<Config, "modelSecret">,
  id: string,
): { webhook: WebhookView; secret: string } {
  const existing = webhookById(db, id);
  if (existing === null) throw new WebhookError("not_found", "no such webhook");
  const secret = generateWebhookSecret();
  const hint = secretHint(secret);
  const enc = encryptKey(cfg.modelSecret, secret, `webhook:${id}`);
  const now = new Date().toISOString();
  saveWebhookSecret(db, id, enc, hint, now);
  const updated = webhookById(db, id)!;
  const last = deliveriesForWebhook(db, id, 1)[0] ?? null;
  return { webhook: webhookView(updated, last), secret };
}

export function deleteWebhook(db: Database, id: string): void {
  if (!removeWebhookRow(db, id)) throw new WebhookError("not_found", "no such webhook");
}

export function listDeliveries(db: Database, webhookId: string, limit = 50): DeliveryView[] {
  if (webhookById(db, webhookId) === null) throw new WebhookError("not_found", "no such webhook");
  const capped = Math.max(1, Math.min(WEBHOOK_LIMITS.maxDeliveriesListed, Math.trunc(limit)));
  return deliveriesForWebhook(db, webhookId, capped).map(deliveryView);
}

function matchesEvent(subscriptions: EventSubscription[], type: SubscribableEvent): boolean {
  return subscriptions.includes("*") || subscriptions.includes(type);
}

function buildEnvelope(
  publicAppOrigin: string,
  type: WebhookEventType,
  data: Record<string, unknown>,
  now: string,
): WebhookEnvelope {
  return {
    id: `evt_${newId()}`,
    source: "tracefolio",
    type,
    timestamp: now,
    instance: publicAppOrigin,
    data,
  };
}

// Enqueues matching deliveries inside the caller's active SQLite transaction (transactional outbox).
// Callers MUST invoke notifyWebhooks() after the transaction commits.
export function enqueueWebhookEventInTx(
  db: Database,
  publicAppOrigin: string,
  type: SubscribableEvent,
  data: Record<string, unknown>,
  now = new Date().toISOString(),
): number {
  const hooks = enabledWebhooks(db).filter((w) => matchesEvent(parseStoredEvents(w.events), type));
  if (hooks.length === 0) return 0;
  const envelope = buildEnvelope(publicAppOrigin, type, data, now);
  const payload = JSON.stringify(envelope);
  for (const hook of hooks) {
    insertDelivery(db, {
      id: newId(),
      webhook_id: hook.id,
      event_id: envelope.id,
      event_type: type,
      payload,
      next_attempt_at: now,
      created_at: now,
    });
  }
  return hooks.length;
}

export function enqueueWebhookEvent(
  db: Database,
  publicAppOrigin: string,
  type: SubscribableEvent,
  data: Record<string, unknown>,
  now?: string,
): number {
  const count = db.transaction(() => enqueueWebhookEventInTx(db, publicAppOrigin, type, data, now)).immediate();
  if (count > 0) notifyWebhooks();
  return count;
}

// Enqueues a synthetic `webhook.test` delivery for one webhook (even if disabled, so admins can
// verify connectivity before enabling it) and wakes the worker.
export function sendTestWebhook(
  db: Database,
  cfg: Pick<Config, "publicAppOrigin">,
  webhookId: string,
  actorName: string,
): DeliveryView {
  const hook = webhookById(db, webhookId);
  if (hook === null) throw new WebhookError("not_found", "no such webhook");
  const now = new Date().toISOString();
  const envelope = buildEnvelope(cfg.publicAppOrigin, "webhook.test", { webhookId: hook.id, webhookName: hook.name, sentBy: actorName }, now);
  const id = newId();
  insertDelivery(db, {
    id,
    webhook_id: hook.id,
    event_id: envelope.id,
    event_type: "webhook.test",
    payload: JSON.stringify(envelope),
    next_attempt_at: now,
    created_at: now,
  });
  notifyWebhooks();
  return deliveryView(deliveriesForWebhook(db, hook.id, 1).find((d) => d.id === id) ?? {
    id,
    webhook_id: hook.id,
    event_id: envelope.id,
    event_type: "webhook.test",
    payload: JSON.stringify(envelope),
    status: "pending",
    attempts: 0,
    next_attempt_at: now,
    last_status: null,
    last_error: null,
    last_latency_ms: null,
    created_at: now,
    delivered_at: null,
  });
}
