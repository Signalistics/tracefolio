// Types for refusals.js, which the runtime imports from TypeScript.
export function notGranted(): { code: "not_granted"; message: string };
export function capabilityNotGranted(name: string): { code: "not_granted"; message: string };
