// Domain errors for outbound webhooks: each carries a stable code that the HTTP layer maps to a status.
export type WebhookErrorCode = "bad_request" | "not_found" | "conflict" | "limit" | "secret_unreadable";

export class WebhookError extends Error {
  constructor(readonly code: WebhookErrorCode, message: string) {
    super(message);
    this.name = "WebhookError";
  }
}
