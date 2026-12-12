// The viewer's comments, the shell's half of runtime/src/comments.ts: the bar's Comment and Comments
// buttons, comment mode's hint, and the panel beside the page (a sheet from the bottom on a narrow
// screen) with a card for each thread and a box to write in. Display only: the server decides who may
// read and write comments (the artifact's info carries openComments only for a viewer who may), what
// each viewer may do with a thread or a comment (the views' canDelete, an answer's canStop and
// canAskAgain), which model Send to Model asks (/api/models), and checks all that is sent, refusing in
// its own words what it will not do.
//
// The page in the frame is not trusted. It is told only the open threads' ids, numbers and spots (an
// anchor less its label, which may be anyone's words sent through the API), whether each was made on
// the version shown, whether comment mode is on, and which spot to show. No comment's text or author,
// and no stream event, ever goes to it. What it says (fromPage) is acted on only as written there: it
// changes nothing on the server, and the requests it may cause are the read of a thread its pin opens,
// once, and one read of the current model, when a pin opens a thread before it was ever read. A pin is
// not acted on while a box has the focus, so a page cannot take a thread from under someone typing.
//
// A list gives each thread with its first comment and its count. A thread is read whole when it is
// opened (in the panel, or by its pin), once, and again whenever a `comments` event names it. Its card
// shows the first comment and the count until it is opened, however much of it has been read.
//
// Here are the state, the requests, the stream's events and what the page is told; comment-cards.js
// draws the cards, kept by thread id and updated in place.
import { SESSION_EXPIRED, api } from "./api.js";
import { composerCard, emptyNote, failedRow, makeBox, syncChildren, threadCard } from "./comment-cards.js";
import { currentResolved } from "./picker.js";

const NEW = "new"; // the key of the new thread's box

const $ = (id) => document.getElementById(id);
const isOpen = (view) => view.resolved === null;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// `pushToPage(kind, data)` reaches the document in the frame (bridge.js); `versionOnScreen()` is the
// version the frame shows; `latestVersion()` is the artifact's live version; `showVersion(n)` opens v<n>.
// Returns {fromPage(method, args), event(data), text(data), resync(), infoChanged(info), withdraw()}.
export function mountComments({ base, pushToPage, versionOnScreen, latestVersion = () => null, showVersion = () => {} }) {
  const modeButton = $("folio-comment");
  const toggle = $("folio-comments-toggle");
  const count = $("folio-comments-count");
  const hint = $("folio-comment-hint");
  const panel = $("folio-comments");
  const list = $("folio-comments-list");
  const openTab = $("folio-comments-open");
  const resolvedTab = $("folio-comments-resolved");

  let allowed = false; // the info carries openComments: this viewer may read and write comments
  let canEdit = false; // the server says this viewer holds files.write (may Edit page / Revert)
  let knownVersion = null; // the artifact's live version as last reported by infoChanged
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
  const reading = new Set(); // threads with a read on its way: one at a time per thread
  const readAgain = new Set(); // news came while that read was out: one more read of it after it
  const stale = new Set(); // cached threads whose server-computed flags (canRevert/canAskAgain) need a fresh read
  let freshnessEpoch = 0; // bumped whenever canEdit or live version changes
  const pieces = new Map(); // thread id -> pieces of an answer added here, so a read sent before one keeps it
  const gone = new Set(); // deleted while open in the panel: kept up, with what was typed
  const deletingHere = new Set();
  const errors = new Map(); // thread id -> what the server said to a Resolve, Reopen or Delete
  const boxes = new Map(); // NEW or a thread id -> {node, textarea, send, error}: kept, so typing survives every render
  const cards = new Map(); // thread id -> its card (comment-cards.js), updated in place
  let composer = null; // the new thread's card, once made
  const failedRows = { open: null, resolved: null };
  const emptyNotes = { open: emptyNote("No open comments. Press Comment, then click the page."), resolved: emptyNote("No resolved comments.") };
  let current; // the model Send to Model asks: {model, remote}, null for none, undefined until read
  let modelReads = 0; // counts reads of it, so an older answer is dropped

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
    readAgain.delete(id);
    stale.delete(id);
    pieces.delete(id);
    gone.delete(id);
    boxes.delete(id);
    cards.delete(id);
    errors.delete(id);
    missing.delete(id);
    if (active === id) active = null;
    if (asking?.thread === id) asking = null;
  }

  // ---- what the page is told ----

  // An anchor as the page is told it: where the spot is (file, path, point, timecode, quote), never its label.
  const SPOT_KEYS = ["file", "path", "x", "y", "timeSec", "quote"];
  const spotOf = (anchor) => Object.fromEntries(SPOT_KEYS.filter((key) => Object.hasOwn(anchor, key)).map((key) => [key, anchor[key]]));

  // The open threads with a spot, each saying whether it was made on the version shown (where the page
  // trusts its path when its words changed); the one open in the panel, while the panel is, has its pin marked.
  function sendThreads() {
    const pinned = allowed ? openViews().filter((v) => v.anchor !== null && !gone.has(v.id)) : [];
    const shownVersion = versionOnScreen();
    pushToPage("comments.threads", {
      threads: pinned.map(({ id, n, anchor, version }) => ({ id, n, anchor: spotOf(anchor), made: version === shownVersion })),
      active: !panel.hidden && pinned.some((v) => v.id === active) ? active : null,
    });
  }

  function setMode(on) {
    mode = on;
    pushToPage("comments.mode", { on });
    render();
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
      if (held && !stale.has(view.id) && held.view.updatedAt === view.updatedAt && held.view.comments.length === held.view.count) continue; // held whole and fresh
      upsert(view);
    }
    listFailed[show] = false;
    if (show === "open") listed = true;
    else resolvedListed = true;
    changed();
    if (askAgain) readThread(active);
    else if (active !== null) readWhole(active); // the thread open in the panel, if the list gave only its start
  }

  // An opened thread held only as the list gave it (or marked stale by a version/access change) is read whole.
  function readWhole(id) {
    const view = viewOf(id);
    if (view && (stale.has(id) || view.comments.length < view.count) && !reading.has(id)) readThread(id);
  }

  // Reads a thread whole. One read of a thread is out at a time: asked for again meanwhile (news of it
  // came), it is read once more when that read is done, however many times it was asked for.
  function readThread(id) {
    if (reading.has(id)) {
      readAgain.add(id);
      return;
    }
    reading.add(id);
    void readOnce(id).finally(() => {
      reading.delete(id);
      if (readAgain.delete(id) && allowed) readThread(id);
    });
  }

  async function readOnce(id) {
    const mine = (reads.get(id) ?? 0) + 1;
    const epoch = freshnessEpoch;
    reads.set(id, mine);
    const piecesBefore = pieces.get(id) ?? 0;
    let view;
    try {
      ({ thread: view } = await api(`${base}/comments/${encoded(id)}`));
    } catch (err) {
      if (reads.get(id) === mine && allowed) {
        if (err?.status === 404) await goneOrLost(id);
        else if (!lost(err)) showError(id, err);
      }
      return;
    }
    if (reads.get(id) !== mine || !allowed) return;
    if (epoch === freshnessEpoch) stale.delete(id);
    upsert((pieces.get(id) ?? 0) === piecesBefore ? view : keepArrived(view, viewOf(id)));
    changed();
  }

  // A read sent before pieces of an answer were added here: an answer whose text shown runs on from the
  // read's keeps its text, so an arriving answer never steps back.
  function keepArrived(view, held) {
    const shownText = new Map((held?.comments ?? []).map((c) => [c.id, c.text]));
    return {
      ...view,
      comments: view.comments.map((c) => {
        const text = shownText.get(c.id);
        return text !== undefined && text.length > c.text.length && text.startsWith(c.text) ? { ...c, text } : c;
      }),
    };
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

  // `then`: null for Comment, "model" for Send to Model (which names the version on screen, whose page
  // the model is shown), "agent" for Leave for an agent.
  async function send(key, then) {
    const box = boxes.get(key);
    if (!box) return;
    if (gone.has(key)) {
      render();
      return;
    }
    box.busy(true);
    box.error.hidden = true;
    try {
      let view;
      if (key === NEW) {
        const body = { text: box.textarea.value, version: versionOnScreen() };
        if (composing?.anchor) body.anchor = composing.anchor; // as the page gave it: the server checks it
        if (then !== null) body.then = then;
        ({ thread: view } = await api(`${base}/comments`, { method: "POST", body }));
        composing = null;
        boxes.delete(NEW);
      } else {
        const body = { text: box.textarea.value };
        if (then !== null) body.then = then;
        if (then === "model" || then === "edit") body.version = versionOnScreen();
        ({ thread: view } = await api(`${base}/comments/${encoded(key)}/replies`, { method: "POST", body }));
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
      box.busy(false);
    }
  }

  // A box's Cancel leaves its thread; a deleted one goes with it.
  function cancel(key) {
    boxes.delete(key);
    if (key === NEW) composing = null;
    else if (active === key) active = null;
    if (gone.has(key)) drop(key);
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

  const stopAnswer = (id, commentId) => act(id, `/answers/${encoded(commentId)}/stop`, { method: "POST" }, ({ thread }) => upsert(thread));

  // Asked again of the model with the version on screen, as Send to Model and Edit page ask.
  const askAgain = (id, commentId) =>
    act(id, `/answers/${encoded(commentId)}/retry`, { method: "POST", body: { version: versionOnScreen() } }, ({ thread }) => upsert(thread));

  const revertEdit = (id, commentId) =>
    act(id, `/answers/${encoded(commentId)}/revert`, { method: "POST" }, ({ thread }) => upsert(thread));

  const stopWaiting = (id) => act(id, "", { method: "PATCH", body: { waiting: false } }, ({ thread }) => upsert(thread));

  async function deleteThread(id) {
    deletingHere.add(id);
    try {
      await act(id, "", { method: "DELETE" }, () => drop(id));
    } finally {
      deletingHere.delete(id);
    }
  }

  // ---- the model Send to Model asks ----

  // What the person's current model comes to, as /api/models says: read when the panel opens and when a
  // box is opened, so a model chosen on the Models page meanwhile shows without a reload. Every box says it.
  async function readModels() {
    const mine = ++modelReads;
    let resolved;
    try {
      resolved = currentResolved((await api("/api/models")).roles);
    } catch (err) {
      if (err?.code !== SESSION_EXPIRED) console.error("Folio: could not read the current model", err);
      return;
    }
    if (mine !== modelReads) return;
    current = resolved === null ? null : { model: resolved.choice.model, remote: resolved.provider.remote };
    for (const box of boxes.values()) box.setModel(current);
  }

  window.addEventListener("folio:model-changed", (event) => {
    const resolved = currentResolved(event.detail.roles);
    modelReads++;
    current = resolved === null ? null : { model: resolved.choice.model, remote: resolved.provider.remote };
    for (const box of boxes.values()) box.setModel(current);
  });

  // ---- the panel ----

  // The person leaves the thread open in the panel: a deleted one goes, and it is shown as any other.
  function leave() {
    for (const id of [...gone]) drop(id);
    active = null;
    asking = null;
  }

  function showPanel(open) {
    panel.hidden = !open;
    if (open) void readModels();
    else leave();
    changed();
  }

  function compose(anchor) {
    composing = { anchor };
    filter = "open";
    panel.hidden = false;
    void readModels();
    render();
    list.scrollTop = 0;
    boxes.get(NEW)?.textarea.focus();
  }

  // `fromPanel`: the person opened it here, so its spot is shown in the page, and the current model is
  // read again. Opened by its pin, the model is read only if it never was. Opened either way, the thread
  // is read whole if it is not yet.
  function openThread(id, fromPanel) {
    const view = viewOf(id);
    if (!view) return;
    if (isKept(id)) {
      // Open already: its card and its spot (or video timecode) are brought back into view, and nothing is drawn again.
      if (fromPanel) pushToPage("comments.reveal", { id });
      cards.get(id)?.node.scrollIntoView({ block: "nearest" });
      return;
    }
    for (const other of [...gone]) if (other !== id) drop(other);
    active = id;
    asking = null;
    if (!gone.has(id)) filter = isOpen(view) ? "open" : "resolved";
    panel.hidden = false;
    if (fromPanel || modelReads === 0) void readModels();
    changed();
    if (fromPanel) pushToPage("comments.reveal", { id });
    readWhole(id);
    cards.get(id)?.node.scrollIntoView({ block: "nearest" });
  }

  const onLatest = () => {
    const shown = versionOnScreen();
    const live = latestVersion();
    return shown === null || live === null || shown === live;
  };

  function syncBoxes() {
    const latest = onLatest();
    for (const box of boxes.values()) box.setEdit(canEdit, latest);
  }

  function boxFor(key) {
    let box = boxes.get(key);
    if (box === undefined) {
      box = makeBox({ send: (then) => send(key, then), cancel: () => cancel(key) });
      box.setModel(current);
      box.setEdit(canEdit, onLatest());
      boxes.set(key, box);
    }
    return box;
  }

  // The card kept for a thread, made the first time it is shown.
  function cardFor(id) {
    let card = cards.get(id);
    if (card === undefined) {
      card = threadCard({
        open: () => openThread(id, true),
        setResolved: (resolved) => setResolved(id, resolved),
        ask: (comment) => {
          asking = { thread: id, comment };
          render();
        },
        confirm: (comment) => (comment === undefined ? deleteThread(id) : deleteComment(id, comment)),
        cancelQuestion: () => {
          asking = null;
          render();
        },
        stop: (comment) => stopAnswer(id, comment),
        askAgain: (comment) => askAgain(id, comment),
        revert: (comment) => revertEdit(id, comment),
        showVersion,
        stopWaiting: () => stopWaiting(id),
      });
      cards.set(id, card);
    }
    return card;
  }

  function drawCard(view) {
    const card = cardFor(view.id);
    const isActive = view.id === active;
    card.update({
      view,
      open: isOpen(view),
      active: isActive,
      gone: gone.has(view.id),
      spotGone: missing.has(view.id),
      onScreen: versionOnScreen(),
      asking: asking?.thread === view.id ? { comment: asking.comment } : null,
      error: errors.get(view.id) ?? null,
      box: isActive ? boxFor(view.id) : null,
    });
    return card.node;
  }

  // Draws one thread's card again, when it is on screen: the rest of the panel and the pins stay as they are.
  function redraw(id) {
    const view = viewOf(id);
    if (view !== undefined && !panel.hidden && cards.get(id)?.node.isConnected) drawCard(view);
  }

  function failedRowFor(show) {
    failedRows[show] ??= failedRow(() => {
      listFailed[show] = false;
      render();
      void readList(show);
    });
    return failedRows[show];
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
    // The cards and boxes are the same elements from render to render and stay where they are; should a
    // box being typed in be moved all the same, it gets its focus and caret back.
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const selection = focused instanceof HTMLTextAreaElement ? [focused.selectionStart, focused.selectionEnd] : null;
    const shown = sorted([...threads.values()].map((t) => t.view).filter((v) => isKept(v.id) || isOpen(v) === (filter === "open")));
    drawnVersion = versionOnScreen();
    syncBoxes();
    const nodes = shown.map(drawCard);
    if (composing) {
      composer ??= composerCard();
      composer.update(composing.anchor, boxFor(NEW));
      nodes.unshift(composer.node);
    }
    if (nodes.length === 0 && filter === "open" && listed) nodes.push(emptyNotes.open);
    if (nodes.length === 0 && filter === "resolved" && resolvedListed) nodes.push(emptyNotes.resolved);
    if (listFailed[filter]) nodes.unshift(failedRowFor(filter));
    syncChildren(list, nodes);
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

  // Whether one of the boxes is being typed in. A real click on a pin in the page takes the focus from
  // it before the pin's call arrives.
  const typing = () => [...boxes.values()].some((box) => box.textarea === document.activeElement);

  // The page's `comments.ui` calls. None is trusted: a pick counts only while the shell has turned
  // comment mode on, and only opens the box; a pin or a list of missing spots counts only for threads
  // held here, and a pin not while a box is being typed in. None changes anything on the server; a pin's
  // thread, opened, may be read once (readWhole).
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
      if (view && isOpen(view) && view.anchor !== null && !gone.has(id) && !typing()) openThread(id, false);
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
    else readThread(data.thread);
  }

  // A `comment-text` event from the artifact's stream: more of a model's answer. It is added when it starts
  // where the text shown ends; any other makes the thread be read again. Shown in the panel only: nothing
  // of it is ever sent to the page.
  function text(data) {
    if (!allowed || !isObject(data) || typeof data.thread !== "string" || typeof data.comment !== "string") return;
    if (typeof data.at !== "number" || typeof data.text !== "string") return;
    const view = viewOf(data.thread);
    const comment = view?.comments.find((c) => c.id === data.comment);
    if (comment === undefined || data.at !== comment.text.length) {
      readThread(data.thread);
      return;
    }
    pieces.set(data.thread, (pieces.get(data.thread) ?? 0) + 1);
    const grown = { ...comment, text: comment.text + data.text };
    upsert({ ...view, comments: view.comments.map((c) => (c === comment ? grown : c)) });
    redraw(data.thread);
  }

  // After a gap in the stream, the lists are read again.
  function resync() {
    if (!allowed) return;
    void readList("open");
    if (resolvedListed) void readList("resolved");
  }

  // The button, the panel and the pins come and go with openComments in the artifact's info.
  // Also tracks `canEdit` and live `currentVersion` so Edit page and Revert stay accurate as versions
  // or access change without a page reload.
  function infoChanged(info) {
    const may = Object.hasOwn(info, "openComments");
    if (!may) {
      withdraw();
      return;
    }
    const nextEdit = info.canEdit === true;
    const nextVersion = info.artifact?.currentVersion ?? null;
    const editChanged = nextEdit !== canEdit;
    const versionChanged = knownVersion !== null && nextVersion !== null && nextVersion !== knownVersion;
    canEdit = nextEdit;
    knownVersion = nextVersion;
    if (!allowed) {
      allowed = true;
      infoCount = info.openComments;
      render();
      void readList("open");
    } else if (editChanged || versionChanged) {
      freshnessEpoch++;
      for (const id of threads.keys()) stale.add(id);
      syncBoxes();
      if (active !== null && !gone.has(active)) readThread(active);
      else render();
    }
  }

  // Everything goes: the button, the panel, the pins and comment mode.
  function withdraw() {
    if (!allowed) return;
    allowed = false;
    canEdit = false;
    knownVersion = null;
    mode = false;
    listed = resolvedListed = false;
    listFailed.open = listFailed.resolved = false;
    active = composing = asking = null;
    filter = "open";
    for (const id of [...threads.keys()]) drop(id);
    stale.clear();
    boxes.clear();
    missing = new Set();
    render();
    pushToPage("comments.mode", { on: false });
    sendThreads();
  }

  return { fromPage, event, text, resync, infoChanged, withdraw };
}
