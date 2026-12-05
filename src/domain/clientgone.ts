// Domain helper: a request whose client hung up before it was answered. Long work (an export, a request
// to a model provider) stops when its caller's signal aborts and says so with this, so the HTTP layer
// answers it as nobody being there rather than as a server fault.
export class ClientGoneError extends Error {
  readonly code = "client_gone";
  constructor() {
    super("the client hung up");
    this.name = "ClientGoneError";
  }
}
