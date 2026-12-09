// Background delivery worker for outbound Standard Webhooks.
// Reads due pending rows from SQLite, enforces DNS SSRF protection, signs each attempt with
// HMAC-SHA256 v1, sends POST with redirect: "manual" and bounded timeout, and applies backoff retries.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { currentVersion } from "../updates";
import { decryptWebhookSecret, onWebhookQueued } from "./index";
import { signWebhook } from "./signing";
import {
  dueDeliveries, markDeliveryDelivered, markDeliveryFailed, markDeliveryRetry, pruneDeliveries,
  type DueDeliveryRow,
} from "./store";
import { assertDeliveryHostAllowed, type HostLookup } from "./url";

export type WebhookFetcher = (url: string, init: RequestInit) => Promise<Response>;

export type WebhookWorkerOptions = {
  fetcher?: WebhookFetcher;
  lookup?: HostLookup;
  backoffMs?: readonly number[]; // delay before retry after attempt 1, 2, ... (length + 1 = max attempts)
  timeoutMs?: number;
  pollMs?: number;
  batchSize?: number;
  retainPerWebhook?: number;
  now?: () => Date;
};

export type WebhookWorker = {
  wake: () => void;
  drain: () => Promise<void>;
  stop: () => Promise<void>;
};

// Retry delays after failures 1, 2, 3, 4 → 5 attempts total (0s, +10s, +1m, +5m, +30m).
const DEFAULT_BACKOFF_MS = [10_000, 60_000, 300_000, 1_800_000] as const;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 15_000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_RETAIN = 100;
const MAX_ERROR_LEN = 500;

function trimError(msg: string): string {
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length <= MAX_ERROR_LEN ? clean : `${clean.slice(0, MAX_ERROR_LEN - 1)}…`;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function startWebhooks(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "webhookAllowLocal">,
  opts: WebhookWorkerOptions = {},
): WebhookWorker {
  const fetcher: WebhookFetcher = opts.fetcher ?? ((url, init) => fetch(url, init));
  const lookup = opts.lookup;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const maxAttempts = backoffMs.length + 1;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const retain = opts.retainPerWebhook ?? DEFAULT_RETAIN;
  const nowFn = opts.now ?? (() => new Date());
  const userAgent = `TraceFolio/${currentVersion()}`;

  const stopController = new AbortController();
  let stopped = false;
  let draining: Promise<void> | null = null;
  let pendingWake = false;

  async function deliverOne(row: DueDeliveryRow): Promise<void> {
    if (stopped) return;
    // Disabled webhooks skip queued regular events (manual webhook.test pings still send).
    if (row.webhook_enabled === 0 && row.event_type !== "webhook.test") {
      markDeliveryFailed(db, row.id, row.attempts, null, "webhook disabled", null);
      pruneDeliveries(db, row.webhook_id, retain);
      return;
    }

    const attempt = row.attempts + 1;
    let secret: string;
    try {
      secret = decryptWebhookSecret(cfg, row.webhook_id, row.webhook_secret_enc);
    } catch (err) {
      markDeliveryFailed(db, row.id, attempt, null, trimError(err instanceof Error ? err.message : String(err)), null);
      pruneDeliveries(db, row.webhook_id, retain);
      return;
    }

    try {
      await assertDeliveryHostAllowed(row.webhook_url, cfg.webhookAllowLocal, lookup);
    } catch (err) {
      markDeliveryFailed(db, row.id, attempt, null, trimError(err instanceof Error ? err.message : String(err)), null);
      pruneDeliveries(db, row.webhook_id, retain);
      return;
    }

    const started = Date.now();
    const now = nowFn();
    const timestampSec = Math.floor(now.getTime() / 1000);
    const signature = signWebhook(secret, row.event_id, timestampSec, row.payload);
    const signal = AbortSignal.any([stopController.signal, AbortSignal.timeout(timeoutMs)]);

    let status: number | null = null;
    let errorMsg: string | null = null;
    let retryable = false;

    try {
      const res = await fetcher(row.webhook_url, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "User-Agent": userAgent,
          "webhook-id": row.event_id,
          "webhook-timestamp": String(timestampSec),
          "webhook-signature": signature,
          "X-Webhook-Event": row.event_type,
        },
        body: row.payload,
      });
      status = res.status;
      // Drain/cancel body to release the underlying socket cleanly.
      try {
        await res.body?.cancel();
      } catch {
        // ignore body cancel error
      }
      if (status >= 200 && status < 300) {
        if (stopped) return;
        markDeliveryDelivered(db, row.id, attempt, status, Date.now() - started, nowFn().toISOString());
        pruneDeliveries(db, row.webhook_id, retain);
        return;
      }
      if (status >= 300 && status < 400) {
        errorMsg = `HTTP ${status} redirect refused`;
        retryable = false;
      } else {
        errorMsg = `HTTP ${status}`;
        retryable = isRetryableStatus(status);
      }
    } catch (err) {
      if (stopped || stopController.signal.aborted) return;
      errorMsg = trimError(err instanceof Error ? err.message : String(err));
      retryable = true;
    }

    if (stopped) return;
    const latency = Date.now() - started;
    if (retryable && attempt < maxAttempts) {
      const delay = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 60_000;
      const nextAt = new Date(nowFn().getTime() + delay).toISOString();
      markDeliveryRetry(db, row.id, attempt, nextAt, status, errorMsg ?? "delivery failed", latency);
    } else {
      markDeliveryFailed(db, row.id, attempt, status, errorMsg ?? "delivery failed", latency);
      pruneDeliveries(db, row.webhook_id, retain);
    }
  }

  async function drainLoop(): Promise<void> {
    while (!stopped) {
      pendingWake = false;
      const batch = dueDeliveries(db, nowFn().toISOString(), batchSize);
      if (batch.length === 0) {
        if (!pendingWake) break;
        continue;
      }
      for (const row of batch) {
        if (stopped) break;
        await deliverOne(row);
      }
      if (batch.length < batchSize && !pendingWake) break;
    }
  }

  const drain = async (): Promise<void> => {
    while (!stopped) {
      if (draining === null) {
        draining = drainLoop()
          .catch((err) => {
            if (!stopped) console.error("webhook worker failed:", err);
          })
          .finally(() => {
            draining = null;
          });
      }
      const current = draining;
      await current;
      if (draining === null && !pendingWake) break;
    }
  };

  const wake = (): void => {
    if (stopped) return;
    pendingWake = true;
    if (draining === null) void drain();
  };

  const unsubscribe = onWebhookQueued(wake);
  const timer = setInterval(wake, pollMs);
  timer.unref();
  wake();

  return {
    wake,
    drain,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clearInterval(timer);
      stopController.abort();
      if (draining !== null) await draining;
    },
  };
}
