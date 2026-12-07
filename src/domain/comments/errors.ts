// Domain rule: the one error the comments domain throws, told apart by code, never by message.
// Pure (no Bun or Node import): anchor.ts throws it, and the page runtime bundles anchor.ts.

export type CommentErrorCode = "not_found" | "forbidden" | "invalid" | "limit" | "busy" | "conflict" | "needs_person";

export class CommentError extends Error {
  constructor(readonly code: CommentErrorCode, message: string) {
    super(message);
    this.name = "CommentError";
  }
}
