// Export: the one queue every format waits in. Memory is what an export costs, so at most two are
// being built at once. A slot is held until the finished file is on disk (see spool.ts), so a slow or
// stalled client costs neither a slot nor memory.
const MAX_EXPORTS = 2;
export const MAX_QUEUED_EXPORTS = 16;

// Too much is waiting, or too much is on disk: the client can try again shortly.
export class ExportBusyError extends Error {
  readonly code = "busy";
  constructor(message: string) {
    super(message);
    this.name = "ExportBusyError";
  }
}

// The client hung up before its export was built, so there is nobody to build it for.
export class ClientGoneError extends Error {
  readonly code = "client_gone";
  constructor() {
    super("the client hung up");
    this.name = "ClientGoneError";
  }
}

let running = 0;
const waiting: (() => void)[] = [];

// Whether any export is being built or waiting (a waiting one implies every slot is held).
export const exportsUnderway = () => running > 0;

// Waits for its place in line, leaving the line if `signal` aborts first.
function waitForSlot(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const wake = () => {
      signal?.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(wake), 1);
      reject(new ClientGoneError());
    };
    waiting.push(wake);
    signal?.addEventListener("abort", leave, { once: true });
  });
}

// Waits for a slot and returns the function that gives it back (safe to call twice).
export async function enterExportQueue(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new ClientGoneError();
  if (running < MAX_EXPORTS) running++;
  else if (waiting.length >= MAX_QUEUED_EXPORTS) throw new ExportBusyError("too many exports are waiting; try again shortly");
  else await waitForSlot(signal); // the slot is handed over still counted
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    // This export's working copies are garbage now. Collected before the next one starts, or they
    // stack up faster than the collector gets to them.
    Bun.gc(true);
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
}
