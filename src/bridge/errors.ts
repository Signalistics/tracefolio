// Bridge: the refusal a capability call answers with. Its code is the capability's own (from the
// page API, runtime/types: `invalid_argument`, `unavailable`, ...), and reaches the page unchanged, with any
// extra fields beside it.
export class CallError extends Error {
  constructor(readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "CallError";
  }
}

// The refusal of a call whose arguments are wrong, under the code most capabilities give it.
export const invalidArgument = (message: string): CallError => new CallError("invalid_argument", message);
