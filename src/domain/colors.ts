// Domain rule: the colours a page draws people in (the `user` capability). Pure, no imports: the page
// runtime bundles it, since a call that failed has no answer to take the neutral colour from.

// Fixed colours (shell-palette-like); src/domain/people.ts picks one by a person's id, so they keep it.
export const COLORS = ["#e5484d", "#f76b15", "#e5a000", "#30a46c", "#12a594", "#3e63dd", "#8e4ec6", "#d6409f"] as const;
// What a viewer with no identity here is drawn in.
export const NEUTRAL_COLOR = "#8b8d98";
