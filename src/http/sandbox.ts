// The iframe sandbox tokens for untrusted pages: one list, used by the content port's CSP and by
// the viewer shell's <iframe sandbox="...">, so the two can never disagree.
export const SANDBOX_TOKENS = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
