// Domain rule: the one error the models domain throws, told apart by code, never by message.
// Messages name the provider or the field, never a key.

export type ModelErrorCode =
  | "bad_request" | "not_found" | "forbidden" | "key_unreadable" | "no_model" | "provider_error" | "provider_timeout";

export class ModelError extends Error {
  constructor(readonly code: ModelErrorCode, message: string) {
    super(message);
    this.name = "ModelError";
  }
}
