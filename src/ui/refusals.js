// The artifact capability's refusal for a page whose declaration does not let it publish itself:
// one wording for both places that refuse, the runtime (runtime/src/caps/artifact.ts bundles this
// file) and the shell (src/ui/bridge.js, which answers a page that goes around the runtime).
export function notGranted() {
  return { code: "not_granted", message: "this page does not publish itself: its artifact declaration does not grant it" };
}

// The refusal for a call to a capability this view did not grant the page (the shell answers a page that
// goes around the runtime's own check).
export function capabilityNotGranted(name) {
  return { code: "not_granted", message: `this view did not grant ${name} to the page` };
}
