// The comments panel's cards: a thread's card, one comment in it, the question asked before a delete,
// the box to write in, and the rows the list shows when it is empty or could not be read. comments.js
// holds the state and says what each card shows; here it is drawn. A card is built once and then
// updated in place: `update` writes only what changed, so a change to one thread touches that card
// alone, a click never lands on a card replaced under it, and a box being typed in is never rebuilt
// (it keeps its text, its focus and its caret). Words from people, agents and models go in as text only.
import { el } from "./dom.js";
import { fullTime, timeAgo } from "./format.js";

// A button whose click is its own, not the card's under it.
export function button(text, className, onClick) {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return b;
}

const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

const setClass = (node, name, on) => {
  if (node.classList.contains(name) !== on) node.classList.toggle(name, on);
};

// Makes `parent`'s children exactly `nodes`, in that order. Those that are not wanted go first, then only
// a node out of place is moved, so a node that stays where it is (a box with the focus) is never moved.
export function syncChildren(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, i) => {
    const at = parent.childNodes[i];
    if (at !== node) parent.insertBefore(node, at ?? null);
  });
}

// The spot a thread is on, as a card names it. The label is the page's or an agent's words, so it is
// only ever text.
function whereOf(anchor) {
  if (anchor === null) return "The whole page";
  return `“${typeof anchor.label === "string" ? anchor.label : ""}”`;
}

// The box to write in. The panel keeps it from update to update; `send` and `cancel` are its buttons'.
export function makeBox({ send, cancel }) {
  const textarea = el("textarea");
  textarea.placeholder = "Write a comment";
  textarea.setAttribute("aria-label", "Write a comment");
  const sendButton = button("Comment", "button small primary", send);
  const actions = el("div", "box-actions");
  actions.append(sendButton, button("Cancel", "button small plain", cancel));
  const error = el("p", "box-error error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const node = el("div", "box");
  node.append(textarea, actions, error);
  return { node, textarea, send: sendButton, error };
}

// One comment: its author, its time and its text, and Delete where it may be deleted here.
function commentItem(onDelete) {
  const node = el("div", "comment");
  const who = el("span", "who");
  const time = el("time");
  const text = el("p", "text");
  let shown = null;
  const remove = button("Delete", "button small plain", () => onDelete(shown.id));
  return {
    node,
    // `actionable`: the thread is open in the panel, and not deleted.
    update(comment, actionable) {
      setText(who, comment.author.display);
      if (shown?.at !== comment.at) {
        time.textContent = timeAgo(comment.at);
        time.dateTime = comment.at;
        time.title = fullTime(comment.at);
      }
      setText(text, comment.text);
      shown = comment;
      syncChildren(node, [...(actionable && comment.canDelete ? [remove] : []), who, time, text]);
    },
  };
}

// The question asked in a card before a delete; its buttons act on what is being asked when pressed.
function questionRow(confirm, cancel) {
  const node = el("div", "question");
  const words = el("p");
  node.append(words, button("Delete", "button small primary", confirm), button("Cancel", "button small plain", cancel));
  return { node, ask: (text) => setText(words, text) };
}

// A thread's card. `act` holds what its controls do for this thread: open(), setResolved(resolved),
// ask(commentId?) for the question, confirm(commentId?) once it is answered, cancelQuestion().
// `update(state)` draws it as `state` says:
//   view       the thread's view
//   open       the thread is not resolved
//   active     it is the thread open in the panel
//   gone       it was deleted while open in the panel
//   spotGone   its spot cannot be found in the document in the frame
//   onScreen   the version on screen (the card says v<n> when the thread's is another)
//   asking     null, or {comment} while a delete is asked about (comment undefined for the thread's)
//   error      what the server said to a change, or null
//   box        the box to reply in, while active
export function threadCard(act) {
  let state = null;
  const node = el("article", "thread");
  const head = el("div", "thread-head");
  const num = el("span", "num");
  const where = el("span", "where");
  const ver = el("span", "ver");
  const resolve = button("", "button small plain", () => act.setResolved(state.open));
  const note = el("p", "thread-note");
  const items = new Map(); // comment id -> commentItem
  const question = questionRow(() => act.confirm(state.asking.comment), () => act.cancelQuestion());
  const actions = el("div", "actions");
  actions.append(button("Delete", "button small plain", () => act.ask(undefined)));
  const error = el("p", "box-error error");
  node.addEventListener("click", () => {
    if (!state.active) act.open();
  });

  function update(next) {
    state = next;
    const { view, open, active, gone, spotGone, asking } = state;
    const detached = open && !gone && spotGone;
    setClass(node, "active", active);
    setClass(node, "resolved", !open);
    setClass(node, "detached", detached);
    if (node.dataset.n !== String(view.n)) node.dataset.n = String(view.n);

    setText(num, `#${view.n}`);
    setText(where, whereOf(view.anchor));
    setText(ver, `v${view.version}`);
    setText(resolve, open ? "Resolve" : "Reopen");
    syncChildren(head, [num, where, ...(view.version !== state.onScreen ? [ver] : []), ...(gone ? [] : [resolve])]);

    const noteText = gone ? "This thread was deleted." : detached ? "The spot this was on is not on this version." : null;
    if (noteText !== null) setText(note, noteText);

    const seen = new Set();
    const shownItems = view.comments.map((comment) => {
      seen.add(comment.id);
      let item = items.get(comment.id);
      if (item === undefined) {
        item = commentItem((id) => act.ask(id));
        items.set(comment.id, item);
      }
      item.update(comment, active && !gone);
      return item.node;
    });
    for (const id of [...items.keys()]) if (!seen.has(id)) items.delete(id);

    const asked = asking !== null && !gone;
    if (asked) question.ask(asking.comment === undefined ? "Delete this thread and its replies?" : "Delete this comment?");
    if (state.error !== null) setText(error, state.error);

    syncChildren(node, [
      head,
      ...(noteText !== null ? [note] : []),
      ...shownItems,
      ...(asked ? [question.node] : []),
      ...(active ? [state.box.node] : []),
      ...(active && view.canDelete && !gone ? [actions] : []),
      ...(state.error !== null ? [error] : []),
    ]);
  }

  return { node, update };
}

// The card of the new thread's box: where it will be, and the box.
export function composerCard() {
  const head = el("div", "thread-head");
  const where = el("span", "where");
  head.append(el("span", "num", "+"), where);
  const node = el("article", "thread active composer");
  return {
    node,
    update(anchor, box) {
      setText(where, whereOf(anchor));
      syncChildren(node, [head, box.node]);
    },
  };
}

// The row that says a list could not be read, with Try again.
export function failedRow(retry) {
  const node = el("div", "comments-failed");
  node.setAttribute("role", "alert");
  node.append(el("p", "error", "Comments could not be loaded."), button("Try again", "button small", retry));
  return node;
}

export const emptyNote = (text) => el("p", "comments-empty", text);
