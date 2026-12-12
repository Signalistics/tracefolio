// The comments panel's cards: a thread's card, one comment in it, the question asked before a delete,
// the box to write in, and the rows the list shows when it is empty or could not be read. comments.js
// holds the state and says what each card shows; here it is drawn. A card is built once and then
// updated in place: `update` writes only what changed, so a change to one thread touches that card
// alone, a click never lands on a card replaced under it, and a box being typed in is never rebuilt
// (it keeps its text, its focus and its caret). A comment's text is drawn again only when it changed, as
// light Markdown made of DOM nodes (richtext.js); every other word from people, agents and models goes in
// as text. What a viewer may do is the views' flags; what each control does, comments.js's.
import { el } from "./dom.js";
import { commentCount, fullTime, timeAgo } from "./format.js";
import { richText } from "./richtext.js";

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

// A button held while the request its press starts is out, so a quick second press sends nothing.
function requestButton(text, className, request) {
  const b = button(text, className, async () => {
    b.disabled = true;
    try {
      await request();
    } finally {
      b.disabled = false;
    }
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

function formatTimecode(sec) {
  const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}.${pad(cs)}` : `${pad(m)}:${pad(s)}.${pad(cs)}`;
}

// The spot a thread is on, as a card names it. The label is the page's or an agent's words, so it is
// only ever text.
function whereOf(anchor) {
  if (anchor === null) return "The whole page";
  if (typeof anchor.timeSec === "number") {
    const tc = formatTimecode(anchor.timeSec);
    const lbl = typeof anchor.label === "string" && anchor.label !== "" && anchor.label !== tc ? ` · ${anchor.label}` : "";
    return `@ ${tc}${lbl}`;
  }
  return `“${typeof anchor.label === "string" ? anchor.label : ""}”`;
}

// The line under a box's buttons: the model Send to Model (and Edit page) asks, or that none is chosen,
// with the way to the Models page. `current` is {model, remote}, or null for no model.
function modelLine(line, current, mayEdit, onLatest) {
  if (current === null) {
    const link = el("a", "", "Models page");
    link.href = "/models";
    line.replaceChildren("No model is chosen. Choose one on the ", link, ".");
  } else {
    const verbs = mayEdit ? "Send to Model and Edit page ask" : "Send to Model asks";
    const remote = current.remote ? " It is remote: the page and the comments leave this machine." : "";
    const stale = mayEdit && !onLatest ? " Switch to the latest version to edit." : "";
    line.replaceChildren(`${verbs} ${current.model}.${remote}${stale}`);
  }
}

// The box to write in. The panel keeps it from update to update. `send(then)` is its sending buttons'
// (then null, "model", "edit" or "agent"), `cancel()` its Cancel's. Returns {node, textarea, error,
// busy(on), setModel(current), setEdit(mayEdit, onLatest)}.
export function makeBox({ send, cancel }) {
  const textarea = el("textarea");
  textarea.placeholder = "Write a comment";
  textarea.setAttribute("aria-label", "Write a comment");
  const comment = button("Comment", "button small", () => send(null));
  const toModel = button("Send to Model", "button small primary", () => send("model"));
  const editPage = button("Edit page", "button small", () => send("edit"));
  editPage.hidden = true;
  const toAgent = button("Leave for an agent", "button small plain", () => send("agent"));
  const actions = el("div", "box-actions");
  actions.append(comment, toModel, editPage, toAgent, button("Cancel", "button small plain", cancel));
  const line = el("p", "box-model");
  line.hidden = true;
  const error = el("p", "box-error error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const node = el("div", "box");
  node.append(textarea, actions, line, error);
  let busy = false;
  let noModel = false;
  let mayEdit = false;
  let onLatest = true;
  let cur; // last current passed to setModel
  let said; // the line's state as last drawn, so a read that changed nothing draws nothing
  const hold = () => {
    comment.disabled = busy;
    toAgent.disabled = busy;
    toModel.disabled = busy || noModel;
    editPage.hidden = !mayEdit;
    editPage.disabled = busy || noModel || !onLatest;
    editPage.title = onLatest ? "" : "Switch to the latest version to edit the page";
  };
  const drawLine = () => {
    const key = cur === undefined ? "unset" : JSON.stringify([cur, mayEdit, onLatest]);
    if (key === said) return;
    said = key;
    line.hidden = cur === undefined;
    if (cur !== undefined) modelLine(line, cur, mayEdit, onLatest);
  };
  return {
    node,
    textarea,
    error,
    busy(on) {
      busy = on;
      hold();
    },
    setModel(current) {
      cur = current;
      noModel = current === null;
      drawLine();
      hold();
    },
    setEdit(nextEdit, nextLatest) {
      mayEdit = nextEdit === true;
      onLatest = nextLatest !== false;
      drawLine();
      hold();
    },
  };
}

// Where a model's answer stands, by its view's `answer.state`, in the words shown under it; null for done.
const ANSWER_WORDS = { answering: "Answering…", stopped: "Stopped", cut: "Cut short", failed: "The model could not answer.", done: null };

// One comment: its author, its time and its text, and Delete where it may be deleted here. A model's
// answer also says where it stands (with Stop while it runs) and why it failed when its view says, with
// Ask again where its view allows. A model edit also shows its version strip and Revert where allowed.
// `act` holds ask(id), stop(id), askAgain(id), revert(id), showVersion(n).
function commentItem(act) {
  const node = el("div", "comment");
  const head = el("div", "comment-head");
  const who = el("span", "who");
  const time = el("time");
  const text = el("div", "text");
  const answer = el("div", "answer");
  const words = el("span", "answer-state");
  const editVer = button("", "button small plain edit-ver", () => {
    if (shown?.answer?.edit?.toVersion != null) act.showVersion(shown.answer.edit.toVersion);
  });
  const revertedNote = el("span", "answer-state");
  const reason = el("p", "answer-reason");
  let shown = null;
  let drawnText = null;
  const remove = button("Delete", "button small plain danger", () => act.ask(shown.id));
  const stop = requestButton("Stop", "button small", () => act.stop(shown.id));
  const again = requestButton("Ask again", "button small", () => act.askAgain(shown.id));
  const revert = requestButton("Revert", "button small", () => act.revert(shown.id));
  return {
    node,
    // `actionable`: the thread is open in the panel, and not deleted.
    update(comment, actionable) {
      setText(who, comment.author.display);
      setText(time, timeAgo(comment.at)); // "just now" moves on whenever the card is drawn
      if (shown?.at !== comment.at) {
        time.dateTime = comment.at;
        time.title = fullTime(comment.at);
      }
      if (comment.text !== drawnText) {
        text.replaceChildren(richText(comment.text, document));
        drawnText = comment.text;
      }
      shown = comment;
      const ans = comment.answer;
      const state = ans?.state;
      const isEdit = ans?.mode === "edit";
      const edit = ans?.edit;
      let stateWords = state === undefined ? null : ANSWER_WORDS[state] ?? null;
      if (isEdit && state === "answering") stateWords = `Editing ${edit?.file ?? "page"}…`;
      else if (isEdit && state === "failed") stateWords = "Could not edit the page.";
      else if (isEdit && state === "done" && (edit?.toVersion === null || edit?.toVersion === undefined)) stateWords = "No changes made";
      setClass(node, "answering", state === "answering");
      if (stateWords !== null) setText(words, stateWords);

      const editNodes = [];
      if (isEdit && state === "done" && edit?.toVersion !== null && edit?.toVersion !== undefined) {
        setText(editVer, `Updated to v${edit.toVersion}`);
        editNodes.push(editVer);
        if (edit.revertedToVersion !== null) {
          setText(revertedNote, `· Reverted in v${edit.revertedToVersion}`);
          editNodes.push(revertedNote);
        } else if (edit.canRevert) {
          editNodes.push(revert);
        }
      }

      const controls = [...(ans?.canStop ? [stop] : []), ...(ans?.canAskAgain ? [again] : [])];
      syncChildren(answer, [...(stateWords !== null ? [words] : []), ...editNodes, ...controls]);
      const why = state === "failed" && typeof ans.error === "string" ? ans.error : null;
      if (why !== null) setText(reason, why);
      syncChildren(head, [who, time, ...(actionable && comment.canDelete ? [remove] : [])]);
      syncChildren(node, [
        head,
        text,
        ...(answer.childNodes.length > 0 ? [answer] : []),
        ...(why !== null ? [reason] : []),
      ]);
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
// ask(commentId?) for the question, confirm(commentId?) once it is answered, cancelQuestion(),
// stop(commentId) and askAgain(commentId) for a model's answer, stopWaiting().
// `update(state)` draws it as `state` says:
//   view       the thread's view
//   open       the thread is not resolved
//   active     it is the thread open in the panel: every comment is shown, not only the first and the count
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
  const waiting = el("div", "waiting");
  waiting.append(el("span", "", "Waiting for an agent"), requestButton("Stop waiting", "button small plain", () => act.stopWaiting()));
  const question = questionRow(() => act.confirm(state.asking.comment), () => act.cancelQuestion());
  const count = el("p", "thread-count");
  const actions = el("div", "actions");
  actions.append(button("Delete thread", "button small plain", () => act.ask(undefined)));
  const error = el("p", "box-error error");
  node.addEventListener("click", () => {
    if (!state.active) act.open();
  });
  head.addEventListener("click", (event) => {
    if (state.active && !(event.target instanceof Element && event.target.closest("button"))) act.open();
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

    // Open in the panel, the card shows every comment; else the first, and how many the thread has when
    // it has more, so the card looks the same whatever of the thread this tab has read.
    const seen = new Set();
    const shownItems = (active ? view.comments : view.comments.slice(0, 1)).map((comment) => {
      seen.add(comment.id);
      let item = items.get(comment.id);
      if (item === undefined) {
        item = commentItem(act);
        items.set(comment.id, item);
      }
      item.update(comment, active && !gone);
      return item.node;
    });
    for (const id of [...items.keys()]) if (!seen.has(id)) items.delete(id);
    const counted = !active && view.count > 1;
    if (counted) setText(count, commentCount(view.count));

    const asked = asking !== null && !gone;
    if (asked) question.ask(asking.comment === undefined ? "Delete this thread and its replies?" : "Delete this comment?");
    if (state.error !== null) setText(error, state.error);

    syncChildren(node, [
      head,
      ...(noteText !== null ? [note] : []),
      ...shownItems,
      ...(counted ? [count] : []),
      ...(view.waiting && !gone ? [waiting] : []),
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
