// The viewer's comments, the shell's half of runtime/src/comments.ts: the bar's Comment and Comments
// buttons, comment mode's hint, and the panel beside the page (a sheet from the bottom on a narrow
// screen) with a card for each thread and a box to write in. Display only: the server decides who may
// read and write comments (the artifact's info carries openComments only for a viewer who may), what
// each viewer may do with a thread or a comment (the views' canDelete), and checks all that is sent.
//
// The page in the frame is not trusted. It is told only the open threads' ids, numbers and anchors (and
// whether each was made on the version shown), whether comment mode is on, and which spot to show. No
// comment's text or author, and no stream event, ever goes to it. What it says (fromPage) is acted on
// only as written there: it changes nothing on the server, and the one request it may cause is the read
// of a thread its pin opens, once.
//
// A list gives each thread with its first comment and its count. A thread is read whole when it is
// opened (in the panel, or by its pin), once, and again whenever a `comments` event names it.
import { SESSION_EXPIRED, api } from "./api.js";
import { el } from "./dom.js";
import { fullTime, timeAgo } from "./format.js";

const NEW = "new"; // the key of the new thread's box

const $ = (id) => document.getElementById(id);
const isOpen = (view) => view.resolved === null;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// A button whose click is its own, not the card's under it.
function button(text, className, onClick) {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return b;
}

// The spot a thread is on, as a card names it. The label is the page's or an agent's words, so it is
// only ever text.
function whereOf(anchor) {
  if (anchor === null) return "The whole page";
  return `“${typeof anchor.label === "string" ? anchor.label : ""}”`;
}

// `pushToPage(kind, data)` reaches the document in the frame (bridge.js); `versionOnScreen()` is the
// version the frame shows. Returns {fromPage(method, args), event(data), resync(), infoChanged(info),
// withdraw()}: the page's `comments.ui` calls, the stream's `comments` events, a gap in the stream,
// the artifact's info read again, and the view closing.
export function mountComments({ base, pushToPage, versionOnScreen }) {
  const modeButton = $("folio-comment");
  const toggle = $("folio-comments-toggle");
  const count = $("folio-comments-count");
  const hint = $("folio-comment-hint");
  const panel = $("folio-comments");
  const list = $("folio-comments-list");
  const openTab = $("folio-comments-open");
  const resolvedTab = $("folio-comments-resolved");

  let allowed = false; // the info carries openComments: this viewer may read and write comments
  let infoCount = 0; // the info's open count, shown until the open list has been read
  let listed = false; // the open list has been read
  let resolvedListed = false;
  let filter = "open";
  let mode = false;
  let active = null; // the id of the thread open in the panel
  let composing = null; // the new thread's box is open: {anchor}, null for the whole page
  let asking = null; // a question in a card: {thread, comment}, comment undefined for the thread
  let clock = 0; // counts changes to the threads held, so a list asked for before one cannot undo it
  let missing = new Set(); // threads whose spot the document in the frame cannot find
  let drawnVersion = null; // the version on screen when the panel was last drawn (cards say v<n> against it)
  const listFailed = { open: false, resolved: false }; // the last read of that list failed
  const threads = new Map(); // id -> {view, stamp}
  const reads = new Map(); // id -> the number of the newest read of it; an older answer is dropped
  const inFlight = new Map(); // id -> how many reads of it are on their way
  const gone = new Set(); // deleted while open in the panel: kept up, with what was typed
  const deletingHere = new Set();
  const errors = new Map(); // thread id -> what the server said to a Resolve, Reopen or Delete
  const boxes = new Map(); // NEW or a thread id -> {node, textarea, send, error}: kept, so typing survives every render

  const viewOf = (id) => threads.get(id)?.view;
  // The thread open in the panel stays shown, with its box, whatever happens to it elsewhere (resolved by
  // someone else, deleted, missing from a list read again), until the person leaves it.
  const isKept = (id) => id === active && !panel.hidden;
  const sorted = (views) => views.sort((a, b) => a.n - b.n);
  const openViews = () => sorted([...threads.values()].map((t) => t.view).filter(isOpen));
  const encoded = (id) => encodeURIComponent(id);

  function upsert(view) {
    threads.set(view.id, { view, stamp: ++clock });
  }

  // Forgets a thread, and any read of it still on its way.
  function drop(id) {
    threads.delete(id);
    reads.set(id, (reads.get(id) ?? 0) + 1);
    gone.delete(id);
    boxes.delete(id);
    errors.delete(id);
    missing.delete(id);
    if (active === id) active = null;
    if (asking?.thread === id) asking = null;
  }

  // ---- what the page is told ----

  // The open threads with a spot, each saying whether it was made on the version shown (where the page
  // trusts its path when its words changed); the one open in the panel, while the panel is, has its pin marked.
  function sendThreads() {
    const pinned = allowed ? openViews().filter((v) => v.anchor !== null && !gone.has(v.id)) : [];
    const shownVersion = versionOnScreen();
    pushToPage("comments.threads", {
      threads: pinned.map(({ id, n, anchor, version }) => ({ id, n, anchor, made: version === shownVersion })),
      active: !panel.hidden && pinned.some((v) => v.id === active) ? active : null,
    });
  }

  function setMode(on) {
    mode = on;
    render();
    pushToPage("comments.mode", { on });
  }

  function changed() {
    render();
    sendThreads();
  }

  // ---- reading ----

  // A read refused with a 404 means this viewer may no longer read comments here, and everything goes; a
  // lapsed sign-in the shell shows. True for those; any other failure is the caller's to say on screen.
  function lost(err) {
    if (err?.status === 404) withdraw();
    return err?.status === 404 || err?.code === SESSION_EXPIRED;
  }

  const messageOf = (err) => String(err?.message ?? err);

  async function readList(show) {
    const since = clock;
    let views;
    try {
      ({ threads: views } = await api(`${base}/comments?show=${show}`));
    } catch (err) {
      if (!lost(err) && allowed) {
        listFailed[show] = true;
        render();
      }
      return;
    }
    if (!allowed) return;
    const seen = new Set(views.map((v) => v.id));
    let askAgain = false; // the open thread is not in the list: read it, to learn whether it went or was resolved
    for (const [id, { view, stamp }] of threads) {
      if (stamp > since || seen.has(id) || gone.has(id) || isOpen(view) !== (show === "open")) continue;
      if (isKept(id)) askAgain = true;
      else drop(id);
    }
    for (const view of views) {
      const held = threads.get(view.id);
      if (held && held.stamp > since) continue; // changed after this list was asked for
      if (held && held.view.updatedAt === view.updatedAt && held.view.comments.length === held.view.count) continue; // held whole
      upsert(view);
    }
    listFailed[show] = false;
    if (show === "open") listed = true;
    else resolvedListed = true;
    changed();
    if (askAgain) void readThread(active);
    else if (active !== null) readWhole(active); // the thread open in the panel, if the list gave only its start
  }

  // An opened thread held only as the list gave it is read whole: one read at a time, and none once it is whole.
  function readWhole(id) {
    const view = viewOf(id);
    if (view && view.comments.length < view.count && !inFlight.get(id)) void readThread(id);
  }

  async function readThread(id) {
    const mine = (reads.get(id) ?? 0) + 1;
    reads.set(id, mine);
    inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
    let view;
    try {
      ({ thread: view } = await api(`${base}/comments/${encoded(id)}`));
    } catch (err) {
      if (reads.get(id) === mine && allowed) {
        if (err?.status === 404) await goneOrLost(id);
        else if (!lost(err)) showError(id, err);
      }
      return;
    } finally {
      inFlight.set(id, inFlight.get(id) - 1);
    }
    if (reads.get(id) !== mine || !allowed) return;
    upsert(view);
    changed();
  }

  // A thread answered 404: it was deleted, or this viewer's access went. The open list tells which.
  async function goneOrLost(id) {
    try {
      await api(`${base}/comments?show=open`);
    } catch (err) {
      if (!lost(err) && allowed) showError(id, err);
      return;
    }
    if (allowed) removed(id);
  }

  // A thread was deleted. One open in the panel stays up, saying so, with whatever is in its box;
  // any other leaves the list.
  function removed(id) {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    if (!threads.has(id)) return;
    if (isKept(id) && !deletingHere.has(id)) {
      gone.add(id);
      asking = null;
    } else {
      drop(id);
    }
    changed();
  }

  // ---- writing ----

  // What the server refused shows in its own words; a 404 is a thread gone or access lost.
  // What the server refused, or a failure of the server or the network, is said in its own words; a 404
  // is a thread gone or access lost.
  async function refused(id, err, show) {
    if (!allowed || err?.code === SESSION_EXPIRED) return;
    if (err?.status === 404) {
      if (id === NEW) lost(err);
      else await goneOrLost(id);
      return;
    }
    show(messageOf(err));
  }

  // A thread that could not be read, or changed, says why on its card.
  function showError(id, err) {
    errors.set(id, messageOf(err));
    render();
  }

  async function send(key) {
    const box = boxes.get(key);
    if (!box) return;
    if (gone.has(key)) {
      render();
      return;
    }
    box.send.disabled = true;
    box.error.hidden = true;
    try {
      let view;
      if (key === NEW) {
        const body = { text: box.textarea.value, version: versionOnScreen() };
        if (composing?.anchor) body.anchor = composing.anchor; // as the page gave it: the server checks it
        ({ thread: view } = await api(`${base}/comments`, { method: "POST", body }));
        composing = null;
        boxes.delete(NEW);
      } else {
        ({ thread: view } = await api(`${base}/comments/${encoded(key)}/replies`, { method: "POST", body: { text: box.textarea.value } }));
        box.textarea.value = "";
      }
      if (!allowed) return;
      upsert(view);
      active = view.id;
      filter = isOpen(view) ? "open" : "resolved";
      changed();
    } catch (err) {
      await refused(key, err, (message) => {
        box.error.textContent = message;
        box.error.hidden = false;
      });
    } finally {
      box.send.disabled = false;
    }
  }

  function cancel(key) {
    boxes.delete(key);
    if (key === NEW) composing = null;
    else if (active === key) active = null;
    changed();
  }

  // A change to a thread, or to a comment in it (`path` after the thread's own address).
  async function act(id, path, request, after) {
    try {
      const answer = await api(`${base}/comments/${encoded(id)}${path}`, request);
      if (!allowed) return;
      errors.delete(id);
      asking = null;
      after(answer);
      changed();
    } catch (err) {
      await refused(id, err, () => showError(id, err));
    }
  }

  // The person's own Resolve or Reopen moves the thread to its tab, and so leaves it.
  const setResolved = (id, resolved) => act(id, "", { method: "PATCH", body: { resolved } }, ({ thread }) => {
    upsert(thread);
    if (active === id) leave();
  });

  const deleteComment = (id, commentId) => act(id, `/replies/${encoded(commentId)}`, { method: "DELETE" }, ({ thread }) => upsert(thread));

  async function deleteThread(id) {
    deletingHere.add(id);
    try {
      await act(id, "", { method: "DELETE" }, () => drop(id));
    } finally {
      deletingHere.delete(id);
    }
  }

  // ---- the panel ----

  // The person leaves the thread open in the panel: a deleted one goes, and it is shown as any other.
  function leave() {
    for (const id of [...gone]) drop(id);
    active = null;
    asking = null;
  }

  function showPanel(open) {
    panel.hidden = !open;
    if (!open) leave();
    changed();
  }

  function compose(anchor) {
    composing = { anchor };
    filter = "open";
    panel.hidden = false;
    render();
    list.scrollTop = 0;
    boxes.get(NEW)?.textarea.focus();
  }

  // `fromPanel`: the person opened it here, so its spot is shown in the page. Opened either way, by
  // the person or by its pin, it is read whole if it is not yet.
  function openThread(id, fromPanel) {
    const view = viewOf(id);
    if (!view || isKept(id)) return; // open already
    for (const other of [...gone]) if (other !== id) drop(other);
    active = id;
    asking = null;
    if (!gone.has(id)) filter = isOpen(view) ? "open" : "resolved";
    panel.hidden = false;
    changed();
    if (fromPanel) pushToPage("comments.reveal", { id });
    readWhole(id);
    list.querySelector(`article[data-n="${view.n}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function boxFor(key) {
    let box = boxes.get(key);
    if (box === undefined) {
      const textarea = el("textarea");
      textarea.placeholder = "Write a comment";
      textarea.setAttribute("aria-label", "Write a comment");
      const sendButton = button("Comment", "button small primary", () => send(key));
      const actions = el("div", "box-actions");
      actions.append(sendButton, button("Cancel", "button small plain", () => cancel(key)));
      const error = el("p", "box-error error");
      error.setAttribute("role", "alert");
      error.hidden = true;
      const node = el("div", "box");
      node.append(textarea, actions, error);
      box = { node, textarea, send: sendButton, error };
      boxes.set(key, box);
    }
    return box;
  }

  function composerCard() {
    const head = el("div", "thread-head");
    head.append(el("span", "num", "+"), el("span", "where", whereOf(composing.anchor)));
    const card = el("article", "thread active composer");
    card.append(head, boxFor(NEW).node);
    return card;
  }

  function commentItem(thread, comment, actionable) {
    const item = el("div", "comment");
    if (actionable && comment.canDelete) {
      item.append(button("Delete", "button small plain", () => {
        asking = { thread: thread.id, comment: comment.id };
        render();
      }));
    }
    const time = el("time", "", timeAgo(comment.at));
    time.dateTime = comment.at;
    time.title = fullTime(comment.at);
    item.append(el("span", "who", comment.author.display), time, el("p", "text", comment.text));
    return item;
  }

  function question(id) {
    const { comment } = asking;
    const row = el("div", "question");
    row.append(
      el("p", "", comment === undefined ? "Delete this thread and its replies?" : "Delete this comment?"),
      button("Delete", "button small primary", () => (comment === undefined ? deleteThread(id) : deleteComment(id, comment))),
      button("Cancel", "button small plain", () => {
        asking = null;
        render();
      }),
    );
    return row;
  }

  function threadCard(view) {
    const isGone = gone.has(view.id);
    const isActive = view.id === active;
    const spotGone = isOpen(view) && !isGone && missing.has(view.id);
    const classes = ["thread", isActive && "active", !isOpen(view) && "resolved", spotGone && "detached"].filter(Boolean);
    const card = el("article", classes.join(" "));
    card.dataset.n = String(view.n);
    const head = el("div", "thread-head");
    head.append(el("span", "num", `#${view.n}`), el("span", "where", whereOf(view.anchor)));
    if (view.version !== versionOnScreen()) head.append(el("span", "ver", `v${view.version}`));
    if (!isGone) head.append(button(isOpen(view) ? "Resolve" : "Reopen", "button small plain", () => setResolved(view.id, isOpen(view))));
    card.append(head);
    if (isGone) card.append(el("p", "thread-note", "This thread was deleted."));
    else if (spotGone) card.append(el("p", "thread-note", "The spot this was on is not on this version."));
    for (const comment of view.comments) card.append(commentItem(view, comment, isActive && !isGone));
    if (asking?.thread === view.id && !isGone) card.append(question(view.id));
    if (isActive) {
      card.append(boxFor(view.id).node);
      if (view.canDelete && !isGone) {
        const actions = el("div", "actions");
        actions.append(button("Delete", "button small plain", () => {
          asking = { thread: view.id };
          render();
        }));
        card.append(actions);
      }
    } else {
      card.addEventListener("click", () => openThread(view.id, true));
    }
    if (errors.has(view.id)) card.append(el("p", "box-error error", errors.get(view.id)));
    return card;
  }

  function failedRow(show) {
    const row = el("div", "comments-failed");
    row.setAttribute("role", "alert");
    row.append(el("p", "error", "Comments could not be loaded."), button("Try again", "button small", () => {
      listFailed[show] = false;
      render();
      void readList(show);
    }));
    return row;
  }

  function render() {
    toggle.hidden = !allowed;
    modeButton.hidden = !allowed;
    hint.hidden = !allowed || !mode;
    if (!allowed) {
      panel.hidden = true;
      list.replaceChildren();
      return;
    }
    count.textContent = String(listed ? openViews().filter((v) => !gone.has(v.id)).length : infoCount);
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    modeButton.setAttribute("aria-pressed", String(mode));
    openTab.setAttribute("aria-pressed", String(filter === "open"));
    resolvedTab.setAttribute("aria-pressed", String(filter === "resolved"));
    if (panel.hidden) return;
    // The boxes are the same elements from render to render; one being typed in keeps the focus.
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const selection = focused instanceof HTMLTextAreaElement ? [focused.selectionStart, focused.selectionEnd] : null;
    const shown = sorted([...threads.values()].map((t) => t.view).filter((v) => isKept(v.id) || isOpen(v) === (filter === "open")));
    drawnVersion = versionOnScreen();
    const cards = [...(composing ? [composerCard()] : []), ...shown.map(threadCard)];
    if (cards.length === 0 && filter === "open" && listed) cards.push(el("p", "comments-empty", "No open comments. Press Comment, then click the page."));
    if (cards.length === 0 && filter === "resolved" && resolvedListed) cards.push(el("p", "comments-empty", "No resolved comments."));
    if (listFailed[filter]) cards.unshift(failedRow(filter));
    list.replaceChildren(...cards);
    if (focused?.isConnected && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
      if (selection) focused.setSelectionRange(...selection);
    }
  }

  // ---- the person's controls ----

  modeButton.addEventListener("click", () => setMode(!mode));
  $("folio-comment-whole").addEventListener("click", () => {
    setMode(false);
    compose(null);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && mode && allowed) setMode(false);
  });
  toggle.addEventListener("click", () => showPanel(panel.hidden));
  $("folio-comments-close").addEventListener("click", () => showPanel(false));
  openTab.addEventListener("click", () => {
    filter = "open";
    leave();
    changed();
  });
  resolvedTab.addEventListener("click", () => {
    filter = "resolved";
    leave();
    changed();
    if (!resolvedListed) void readList("resolved");
  });

  // ---- what comes in ----

  // The page's `comments.ui` calls. None is trusted: a pick counts only while the shell has turned
  // comment mode on, and only opens the box; a pin or a list of missing spots counts only for threads
  // held here. None changes anything on the server; a pin's thread, opened, may be read once (readWhole).
  function fromPage(method, args) {
    if (!allowed) return;
    if (method === "ready") {
      // A new document in the frame (another version, another file): it hears the state, and its own
      // missing spots replace the last document's.
      const redraw = missing.size > 0 || drawnVersion !== versionOnScreen();
      missing = new Set();
      pushToPage("comments.mode", { on: mode });
      sendThreads();
      if (redraw) render();
    } else if (method === "picked") {
      const [anchor] = args;
      if (!mode || !isObject(anchor)) return;
      setMode(false);
      compose(anchor);
    } else if (method === "pin") {
      const [id] = args;
      const view = typeof id === "string" ? viewOf(id) : undefined;
      if (view && isOpen(view) && view.anchor !== null && !gone.has(id)) openThread(id, false);
    } else if (method === "placed") {
      const ids = isObject(args[0]) && Array.isArray(args[0].missing) ? args[0].missing : null;
      if (ids === null) return;
      const next = new Set(ids.filter((id) => typeof id === "string" && threads.has(id)));
      if (next.size === missing.size && [...next].every((id) => missing.has(id))) return;
      missing = next;
      render();
    } else if (method === "left") {
      if (!mode) return;
      mode = false;
      render();
    }
  }

  // A `comments` event from the artifact's stream: that one thread is read again, or dropped.
  function event(data) {
    if (!allowed || !isObject(data) || typeof data.thread !== "string") return;
    if (data.gone === true) removed(data.thread);
    else void readThread(data.thread);
  }

  // After a gap in the stream, the lists are read again.
  function resync() {
    if (!allowed) return;
    void readList("open");
    if (resolvedListed) void readList("resolved");
  }

  // The button, the panel and the pins come and go with openComments in the artifact's info.
  function infoChanged(info) {
    const may = Object.hasOwn(info, "openComments");
    if (!may) {
      withdraw();
    } else if (!allowed) {
      allowed = true;
      infoCount = info.openComments;
      render();
      void readList("open");
    }
  }

  // Everything goes: the button, the panel, the pins and comment mode.
  function withdraw() {
    if (!allowed) return;
    allowed = false;
    mode = false;
    listed = resolvedListed = false;
    active = composing = asking = null;
    filter = "open";
    for (const id of [...threads.keys()]) drop(id);
    boxes.clear();
    missing = new Set();
    render();
    pushToPage("comments.mode", { on: false });
    sendThreads();
  }

  return { fromPage, event, resync, infoChanged, withdraw };
}
