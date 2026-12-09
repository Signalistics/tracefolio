// Shared types and event catalog for TraceFolio outbound Standard Webhooks.

export const SUBSCRIBABLE_EVENTS = [
  "artifact.created",
  "artifact.version_created",
  "artifact.trashed",
  "artifact.restored",
  "comment.created",
  "comment.waiting",
  "comment.resolved",
  "comment.reopened",
] as const;

export type SubscribableEvent = (typeof SUBSCRIBABLE_EVENTS)[number];
export type WebhookEventType = SubscribableEvent | "webhook.test";
export type EventSubscription = SubscribableEvent | "*";

export type WebhookEnvelope<T = Record<string, unknown>> = {
  id: string;
  source: "tracefolio";
  type: WebhookEventType;
  timestamp: string;
  instance: string;
  data: T;
};

export type DeliveryStatus = "pending" | "delivered" | "failed";

export type WebhookView = {
  id: string;
  name: string;
  url: string;
  events: EventSubscription[];
  secretHint: string;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastDelivery: {
    status: DeliveryStatus;
    eventType: string;
    httpStatus: number | null;
    error: string | null;
    at: string;
  } | null;
};

export type DeliveryView = {
  id: string;
  webhookId: string;
  eventId: string;
  eventType: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  lastStatus: number | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  createdAt: string;
  deliveredAt: string | null;
};

export type CreateWebhookInput = {
  name: unknown;
  url: unknown;
  events: unknown;
  enabled?: unknown;
};

export type UpdateWebhookInput = {
  name?: unknown;
  url?: unknown;
  events?: unknown;
  enabled?: unknown;
};
