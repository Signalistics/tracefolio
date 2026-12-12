# The page API

A page published to TraceFolio reaches TraceFolio through one call, `window.claude.use(name)`, the same call a
page written for claude.ai makes. This is the reference for what TraceFolio answers. The short version, with
who may use each ability, is the table in [What pages can do](README.md#what-pages-can-do).

TypeScript declarations for everything here are in `runtime/types/`. They are global declarations, so a
page project can add that folder to its `tsconfig.json` `include` and get types for `window.claude`.

## Getting an ability

```js
const db = await window.claude.use("db");
if (db === null) {
  // not available here: carry on without it
}
```

`use(name)` returns a promise of the ability's object, or of `null`. It resolves `null` when:

- this view does not serve that name (see the next section), or TraceFolio does not know it;
- the page is not inside TraceFolio's viewer (a copy opened on its own);
- the viewer has not answered within 10 seconds.

A page should work, in some reduced form, when it gets `null`. Asking for the same name twice gives the
same frozen object. The handshake with the viewer starts as the page loads, before the page's own
scripts run.

### What a view serves

| Name | Served when |
|---|---|
| `permissions` | always; it is built in and cannot be declared |
| `user` | always |
| `artifact`, and `self` (an older name for it) | always |
| `db` | the version being shown declares `db` |
| `assets` | the version being shown declares `assets`, and the viewer may use assets under the current version (an Editor or the owner; a Contributor too when it declares `{"upload": "interact"}`) |
| `downloads` | the version being shown declares `downloads` |
| `room` | both the version being shown and the current version declare `room`, except in an exported copy |
| `sample` | both the version being shown and the current version declare `sample`, for a signed-in person (excluded in exported copies and for agent tokens) |
| `tts` | both the version being shown and the current version declare `tts`, for a signed-in person (excluded in exported copies and for agent tokens) |
| `dictation` | both the version being shown and the current version declare `dictation`, for a signed-in person (excluded in exported copies and for agent tokens) |
| `camera`, `location`, `screen`, `motion` | both the version being shown and the current version declare that sensor, for a signed-in person (excluded in exported copies and for agent tokens) |
| `files` | both the version being shown and the current version declare `files` with matching `root` and `path`, for a signed-in person (excluded in exported copies and for agent tokens) |
| `mcp` | both the version being shown and the current version declare `mcp`, for a signed-in person (excluded in exported copies and for agent tokens) |

A page declares what it uses when it is published, as a JSON object of name to options: for example
`{"db": {}, "downloads": true}`. Declaring `permissions`, `desktop`, a name TraceFolio does not know, or both
`artifact` and `self`, refuses the publish.

### When a call is refused

A refused call rejects with a plain object, not an `Error`:

```js
try {
  await db.doc("polls/lunch").set({ open: true });
} catch (err) {
  console.log(err.code, err.message); // e.g. "invalid_argument", "this viewer may not write this document"
}
```

`code` is the thing to branch on; some codes carry extra fields, listed below. Two codes can come from
any call that rejects at all:

- `unavailable`: the viewer could not be reached, or the server or network failed. A page may try again.
- `revoked`: the viewer lost access while the page was open. Every call from then on rejects with it,
  and live `db` and `room` listeners end with it. When the artifact's sharing changed, the viewer also closes the
  page; when the person was taken out of the group that granted access, the page stays on screen
  until its link expires or the viewer reloads.

Arguments travel as JSON (as structured clones where a call takes a `Blob`). An argument that cannot
make the trip is refused before it leaves the page.

## `artifact` (also `self`)

The page's own versions, and the titles of other artifacts.

- `metadata(refs)` takes an array of artifact ids or links and resolves an object with one entry per
  string, keyed by it: `{id, title, type}`. An artifact the viewer cannot open, or a string that names
  none, gets `{id: "", title: "", type: null}`. Up to 200 distinct artifacts per call are looked up;
  later ones get the empty entry. It never rejects.
- `publish(content)` saves a new version as the viewer. It works only when the version declares
  `artifact` (or `self`) without `"publish": false`, and the viewer is an Editor or the owner.
  - A string is a whole new page. It must start with `<!doctype html>`. The view reloads onto the new
    version.
  - An object changes only the files it names, keyed by path; `index.html` is the page. Each value is a
    string (stored as a text file), a `Blob`, `{content, contentType?, ifMatch?}`, `null` (remove the
    file) or `{delete: true, ifMatch?}`. A file's type is its `contentType`, else the Blob's own type,
    else the one its extension gives; a file with none of these is refused. The page keeps running,
    unless other publishes changed files in between, when the view reloads too.
  - `ifMatch` is the sha256 the file must have in the live version (`null`: it must not exist yet).
    When every path a publish touches has one, they replace the check that nobody else published
    since this view's version.
  - It resolves `{version}` (a string), plus `shas` (each written path's sha256) when `ifMatch` was
    used, and `changed` (the files others changed since this view's version, each `{path, sha256}`)
    when `ifMatch` covered every path.
  - It rejects `not_granted` (the declaration does not allow it), `not_writer` (the viewer may not
    publish), `conflict` (someone published first: `live` is the live version, and per-file checks add
    `paths` and `changed`; the view moves to the live version), `invalid_content` (a bad path or type,
    a page that is not a whole document, or too many files, with `limit: {kind: "files", max}`),
    `too_large`, `transform_error` (an argument that cannot be sent) or `upstream_error`.
- `edit(ops)` is not supported. It rejects `not_writer` when publishing is allowed, else `not_granted`.
- `sync(fn)` runs `fn` and saves nothing. It resolves when publishing is allowed, else rejects
  `not_granted`.

Version limits: the page and each text file up to 16 MiB, other files 15 MiB, video 4 GiB, and 511
files per version (an administrator may change these).

## `db`

Small JSON documents the page shares between everyone who opens it, read, written and watched live.

### Paths

A path is segments joined by `/`. A document path has an even number of segments (`polls/lunch`), a
collection path an odd number (`polls`). A path has at most 16 segments and 1000 bytes; each segment
is at most 200 bytes of letters, digits and `_ - . ~ : @ +`, and never `.` or `..` alone. A builder
given a path that breaks these rules throws a `TypeError` at once.

### Calls

- `db.doc(path)` and `db.collection(path)` make references; nothing is read until you ask.
- A document reference has `id` (its last segment), `path` and:
  - `get()`: a snapshot `{id, exists, data(), metadata}`. A document the viewer may not read looks the
    same as one that does not exist.
  - `set(data)`: replaces the whole document, creating it if needed.
  - `update(data)`: merges into an existing document (objects key by key; anything else, arrays too,
    is replaced). It rejects `invalid_argument` when the document does not exist.
  - `delete()`: removes the document. Documents below its path stay.
  - `acquire({holder, ttlMs?, data?})`: takes a lease on the document for `holder` (any non-empty
    string of up to 200 bytes), so that one holder at a time may claim it. `ttlMs` defaults to 30
    seconds and is kept between 1 second and 10 minutes. `data` is merged in when the lease is taken,
    and a document that does not exist is created. Resolves `{acquired: true, version, expiresAt,
    holder}`, or `{acquired: false, expiresAt}` while someone else holds it. The same holder may
    renew its own lease.
  - `onSnapshot(next, error?)`: calls `next` with the document now and again whenever it changes.
    Returns a function that stops listening.
  - `collection(path)`: a collection below this document.
- A collection reference has `path` and:
  - `doc(id?)`: a document in it; with no id, a new random 20-character one.
  - `add(data)`: `set` on a new document with a random id; resolves its reference.
  - the query calls below, which it shares with every query built from it.
- A query is built with `where(field, op, value)`, `orderBy(field, "asc" | "desc")` and `limit(n)`,
  each returning a new query, and read with `get()` or `onSnapshot(next, error?)`.
  - Operators: `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not-in`, `array-contains`. Up to 10 filters;
    `in` and `not-in` take an array of at most 30 values. `value` may not be `undefined` (use `null`).
  - Filters and ordering look at top-level fields only. A document without the field matches no filter,
    `!=` and `not-in` included.
  - One `orderBy` per query. Without it, results are in document id order. Documents missing the
    ordered field come last in either direction. Values of different types order as null, boolean,
    number, string, array, object.
  - `limit` is 1 to 1000.
  - A query snapshot has `docs`, `size`, `empty`, `metadata` and `docChanges()`, which lists each
    document `added`, `modified` or `removed` since the last delivery, with `oldIndex` and `newIndex`
    (-1 where absent). The first delivery lists every document as `added`.

Snapshots are frozen, data included. `metadata.fromCache` and `metadata.hasPendingWrites` are always
false: TraceFolio keeps no copy in the page, and a write resolves once it is stored.

### Live listeners

A listener reads again whenever a document it covers changes (a document listener, its document; a
query listener, any document directly in its collection), and calls `next` only when the result
differs from the last one it delivered. After the viewer's connection drops and comes back, every
listener reads again. A view may hold 64 live listeners; another one hears `resource_exhausted`.

A listener ends on `invalid_argument`, `resource_exhausted`, `revoked`, `quota_exceeded` or
`not_granted`, which its `error` callback hears once (with no callback, it is reported as an uncaught
error is). Any other failure is retried quietly, 1 second apart at first and up to 30 seconds.

### Limits and refusals

A document is a JSON object of at most 256 KiB, nested at most 32 levels deep, with finite numbers and
plain objects. A page's database holds at most 25,000 documents (`quota_exceeded` past that). Calls
reject `invalid_argument` for a bad call or a write the rules do not allow, `unavailable` when the
current version declares no `db`, and `not_granted` for a write from an exported copy.

### Access rules

Who may read and write which paths follows the viewer's level and the page's `rules`, always the
current version's, even when someone is looking at an older version.

Levels, lowest first: `view` (Viewers and Commenters), `interact` (Contributors), `admin` (Editors),
`owner`. With no rules, everyone who can open the page reads, and Contributors and up write.

Each rule is `{path, read?, write?}`, declared as `{"db": {"rules": [...]}}`:

- `path` is a document or collection path, or `""` for the root. A rule covers its path and everything
  below it; the deepest covering rule that sets a level decides it. Writing always needs at least the
  level reading needs.
- A path may end in `{self}` (as its last segment, never the whole path), which matches only the
  viewer's own id (the one `user.me()` gives). The
  rule at the path without `{self}` (its prefix) must set both `read` and `write`, and it alone applies
  to other people's subtrees there. A viewer's own subtree gets, for each of read and write, the lower
  of two levels: the one all the rules give and the one they give without the `{self}` rule.
- `self` as a level ranks above `owner`: no one reaches a path that needs it except through their own
  `{self}` subtree. It may be set only on a rule whose path is a declared `{self}` rule's path without the
  `{self}`, and `read: "self"` needs `write: "self"`.
- Every page has an implicit `data/users/{self}` rule: each viewer's `data/users/<id>/` subtree stays
  private to them until the page adds a rule at `data/users`.
- A `{self}` rule may not sit inside another `{self}` rule's subtree. The one exception is
  `data/users/{self}` beside `data/{self}`.
- At most 64 rules, each path once.

For example, an event page where everyone reads the replies, each person writes their own, and an
Editor may correct any:

```json
{"db": {"rules": [
  {"path": "rsvps", "read": "view", "write": "admin"},
  {"path": "rsvps/{self}", "read": "view", "write": "interact"}
]}}
```

`user.can("data.write")` says whether the viewer's level lets them write where only the root rule applies.
`folio data` (see the [README](README.md#seeding-and-checking-a-pages-data)) reads and writes the same
documents from a terminal.

## `user`

Who is looking at the page. Its calls never reject: a call that fails resolves the "nothing known"
value. What it tells depends on the current version's `user` declaration:

| Declaration | What the page learns |
|---|---|
| none | whether the viewer is the owner, and whether they may edit |
| `{"user": {}}` | also an id for the viewer, stable for them on this artifact and different on every other |
| `{"user": {"scopes": ["profile"]}}` | also display names |
| `"email"` in `scopes` | also email addresses |

- `me()` resolves `{id, name, avatarUrl, color, email, isOwner, canEdit}`. Without a declaration, `id` is
  null and `color` is a neutral grey; `name` is "" without `profile`, `email` null without `email`.
  `canEdit` is true for Editors and the owner. `avatarUrl` is always "": TraceFolio keeps no pictures.
- `isOwner()`, `canEdit()`, `id()`, `name()` and `email()` resolve the matching field of `me()`.
  `avatarUrl()` resolves null.
- `can(action)` resolves whether the viewer may `"files.write"` (publish), `"assets.write"` (upload or
  delete any asset), `"people.add"` (change the sharing), `"comments.read"` and `"comments.write"`
  (read and write the artifact's comments), `"comments.moderate"` (delete anyone's comment)
  or `"data.write"` (see `db`). Any other name is false. It resolves null when the call fails.
  The comments actions only say what the viewer may do in the viewer: a page gets no comments API
  (`use("comments")` resolves `null`), and the viewer itself shows the comments.
- `profiles(ids)` resolves one entry per id: `{id, name, avatarUrl, color, email, isMe, guest, roles}`.
  Only people who can open the artifact resolve, and only with the `profile` scope; anyone else gets
  `name` "" and `email` null. `guest` is always false and `roles` always null.
- `search(query)` resolves up to 8 profiles of people who can open the artifact whose display name
  contains `query`, ignoring case, names that start with it first. It needs the `profile` scope and is
  empty without it.

A person's `color` is picked from their id, so it stays the same on every visit.

## `assets`

Files the page uploads and keeps beside its versions, served by id from TraceFolio's content address.
An Editor or the owner reaches every asset. When the version declares `{"assets": {"upload": "interact"}}`,
a Contributor may upload too, and reaches only the files they uploaded.

- `upload(blob, {type}?)` stores a non-empty `Blob` or `File`. Its type is `type`, else the Blob's own,
  and must be a bare media type with no parameters. An SVG is cleaned of anything that runs, and one
  that is not a well-formed SVG document is refused. Resolves `{id, url, sizeBytes, contentType}`;
  `url` is where the page can load it. For videos that need background H.264/AAC conversion, the server
  emits a `folio:asset-updated` custom event on `window` (`detail: {assetId, status}`) when conversion
  finishes, and serves read-only status/metadata at `/_blob/<id>/info` and the untouched master at
  `/_blob/<id>/original`. Rejects `invalid_request`, `unsupported_type`, `too_large`,
  `quota_or_state` (the artifact is full, or gone), `not_granted`, `upstream_auth` (the viewer's sign-in
  lapsed) or `upstream_error`.
- `list()` resolves `{assets, usage}`. `assets` is the reachable files, oldest first, each `{id, url,
  contentType, sizeBytes, createdAt}`. `usage` is `{files, bytes, maxFiles, maxBytes}` for the whole
  artifact, every uploader's files included.
- `delete(ref)` takes an id, or a url an upload or a listing gave, and resolves `{deleted}` (false when
  there was no such asset). A Contributor naming someone else's file gets `not_uploader`; a bad
  argument, `invalid_request`.

Limits: 1000 files and 20 GiB per artifact. A file is at most 15 MiB, a text file 16 MiB, an SVG
2 MiB and a video 4 GiB (an administrator may change all but the SVG limit).

## `downloads`

- `save({filename, data})` offers the viewer a file. `data` is a non-empty string, `Blob`, `ArrayBuffer`
  or typed array. TraceFolio shows the viewer the file's name and size, and saves it only when they press
  Save. Resolves `{status: "saved"}`.
- The name is cleaned first: only the part after the last `/` or `\` is kept, invisible characters are
  dropped, runs of spaces become one, trailing dots and spaces go, and it is cut to 240 bytes, keeping
  its extension. It must end in one of `gif png jpg jpeg webp mp4 webm mov txt json md docx pptx epub
  csv ttf html svg pdf xlsx zip fig`, in any case. The file is saved with the type its extension gives.
- One save waits for the viewer at a time. After the viewer declines, the page must wait 2 seconds
  before asking again.
- Rejects `declined`, `rate_limited`, `rejected_extension`, `bad_request`, or `unavailable` (the page
  went away, or the viewer could not be asked). A `request` field rejects `request_unknown`: TraceFolio never
  asks a page for a file.
- A save has no size limit.

## `room`

Ephemeral real-time presence, broadcasts and named sub-rooms shared across open views of the same
artifact. Nothing is written to the database: when every view closes (or the server restarts), the
room is empty.

Declare `{"room": true}`, `{"room": {}}`, or `{"room": {"topics": {"<topic>": "interact" | "admin"}}}`
(up to 16 topic entries). Any topic not listed defaults to `admin` (Editors and owners). As with `db`,
topic permissions follow the artifact's current version even on an older open view.

### Presence and peers

- `presence(patch)` merges a plain JSON object into this view's presence state (top-level `null` removes
  a key; merged presence at most 4 KiB). Local `peers()` updates at once, and network sends coalesce at
  ~30 Hz so `pointermove` updates stay smooth.
- `peers()` returns a frozen array of frozen `Peer` objects (`{peer, by, isMe, sameTab, kind, guest,
  presence, updatedAt}`). Unchanged peers keep the same object reference (`===`) across deliveries.
  `by` is the sender's `user.id()` when the current version also declares `user`, else `null`.
- `onPeers(handler, onError?)` delivers `{peers, joined, left, updated}` at most once per animation
  frame (`change.peers === room.peers()`).

### Events and named rooms

- `emit(topic, data?)` broadcasts an ephemeral event (`topic` matches `^[a-z][a-z0-9_.-]{0,47}$`,
  `data` is optional JSON up to 4 KiB) to every peer in the room, including the sender (`isMe: true`,
  `sameTab: true`). When `!connected()`, `emit` resolves quietly without echoing. Rejects `not_permitted`
  when the viewer's level is below the topic's level, `invalid_argument` for bad inputs, or `revoked`.
- `on(topic, handler, onError?)` receives frozen `{topic, data?, peer, by, isMe, sameTab, kind, guest}`
  messages. Passing a non-function `handler` throws `TypeError` synchronously; a malformed topic calls
  `onError` with `invalid_argument`.
- `join(name)` joins a named sub-room (`^[a-z0-9][a-z0-9_.-]{0,47}$`, up to 16 per view) with its own
  isolated presence, peers and events, and resolves a `NamedRoom` handle with `leave()`. Calling
  `leave()` stops that room's listeners without firing `onError`.
- `connected()` and `onConnection(handler, onError?)` report whether the room WebSocket is live. On a
  brief disconnect the shell reconnects automatically, preserving `peer`, lobby presence and active
  named rooms.
- `canSendToClaudeSession()` resolves `"off"`, and `sendToClaudeSession()` rejects `claude_unavailable`
  (TraceFolio has no chat session beside the page).

Limits: 4 KiB per payload or merged presence (max nesting depth 32), 40 messages/s sustained (burst 80)
per view, 16 named rooms per view, and up to 256 peers in a snapshot. Exported copies resolve
`use("room")` to `null`.

## `sample`

Ask the viewer's configured AI model (from **Settings → Models**). Declare `{"sample": true}` or
`{"sample": {}}`. As with `room`, `sample` requires the capability on both the viewed version and
the current version, and resolves `null` on exported copies.

Because prompts may go to a remote provider or spend a viewer's API credits, `sample` requires the
viewer's consent per artifact. On the first call (or via `permissions.request(["sample"])`), the
viewer shell shows a dialog naming the provider, model, and whether it is local or remote. The
viewer's **Allow** or **Deny** choice is saved for that artifact and can be changed anytime from
**Permissions** in the viewer top bar (or via `permissions.manage()`).

- `complete(request)` takes either a prompt string or `{prompt?, messages?, system?, modelTier?, maxTokens?, temperature?, signal?}`
  and resolves `{text, finishReason, model}`.
  - Provide either `prompt` (a non-empty string) or `messages` (1–64 `{role: "user" | "assistant", content, images?}` entries), not both.
  - `modelTier`: `"default"` → viewer's `default` role, `"quick"` → `smol`, `"complex"` → `think`. When
    `modelTier` is omitted and any message includes `images`, TraceFolio routes to the viewer's `vision` role
    (falling back to `default`).
  - `images` (user messages only): up to 4 `{mediaType, base64}` entries (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, max 5 MiB decoded each).
  - `maxTokens`: optional integer `1..16384`. `temperature`: optional finite number `0..2` (clamped to `1` on Anthropic providers; omitted on thinking/reasoning roles).
  - `signal`: optional `AbortSignal` to cancel an in-flight call.
- `stream(request, onChunk?)` sends the same request with streaming enabled, calling `onChunk({delta, text})`
  as tokens arrive and resolving the final `{text, finishReason, model}`.
- Rejects `not_granted` (viewer denied or revoked consent), `invalid_argument`, `unavailable` (no model
  configured or capability removed), `rate_limited` (at most 3 concurrent `sample` requests per viewer),
  `timeout`, `aborted`, `upstream_error`, or `revoked`.

Limits: 64 messages, 200,000 prompt characters, 4 images (5 MiB each), 262,144 reply characters, and 3
concurrent requests per viewer.

## `tts`

Synthesize text into spoken audio through a configured OpenAI-compatible `/audio/speech` endpoint
(configured under **Settings → Models → Speech (text-to-speech)**). Declare `{"tts": true}` or
`{"tts": {}}`. As with `sample`, `tts` requires the capability on both the viewed and current
versions, requires per-artifact viewer consent (prompted once on first use or via
`permissions.request(["tts"])`, and manageable in the viewer top bar's **Permissions** dialog), and
resolves `null` on exported copies and for agent tokens.

- `synthesize(text, options?)` turns a non-empty string (at most 4,096 characters) into audio bytes
  and resolves `{blob, contentType, voice}` (`blob` is a `Blob`).
  - `voice`: one of the four logical voice names (`"warm"`, `"clear"`, `"bright"`, `"deep"`,
    default `"warm"`, mapped to the configured provider voices — defaults `nova`, `alloy`,
    `shimmer`, `onyx`), or a direct voice id (`1–64` characters of letters, digits, `_`, `.`, `-`).
  - `speed`: number from `0.25` to `4.0` (default `1.0`).
  - `format`: `"mp3"`, `"wav"`, `"opus"`, `"ogg"`, `"flac"`, or `"aac"` (default `"mp3"`).
  - `signal`: optional `AbortSignal` to cancel synthesis (and playback in `speak()`).
- `speak(text, options?)` calls `synthesize(text, options)` and plays the audio in the page,
  resolving `{done, stop}` (`done` resolves when playback ends or stops; `stop()` stops playback
  and frees the blob URL).
- `stop()` stops all active `speak()` playbacks.
- `voices()` resolves `["warm", "clear", "bright", "deep"]`.
- Rejects `not_granted` (viewer denied or revoked consent), `invalid_argument`, `unavailable`
  (no speech endpoint configured or capability removed), `rate_limited` (at most 3 concurrent
  `tts` requests per viewer), `timeout`, `aborted`, `upstream_error`, or `revoked`.

Limits: 4,096 input characters, 16 MiB audio response, 60 s timeout, and 3 concurrent requests per viewer.

## `dictation`

Record speech from the viewer's microphone (captured by the viewer shell, never directly inside the
sandboxed page) or transcribe an existing audio `Blob` through a configured OpenAI-compatible
`/audio/transcriptions` endpoint (configured under **Settings → Models → Dictation (speech-to-text)**).
Declare `{"dictation": true}` or `{"dictation": {}}`. As with `sample` and `tts`, `dictation` requires
the capability on both the viewed and current versions, requires per-artifact viewer consent (prompted
once on first use or via `permissions.request(["dictation"])`, and manageable in the viewer top bar's
**Permissions** dialog), and resolves `null` on exported copies and for agent tokens.

While the microphone is open, the viewer bar displays a visible **Listening…** indicator with a **Stop**
button. Closing, reloading, switching versions, losing access, or revoking `dictation` permission stops
the microphone tracks immediately and discards any un-uploaded recording.

- `start(options?)` opens a live microphone dictation session in the viewer shell and resolves a frozen
  session handle `{state, done, stop(), cancel(), onState(cb), onPartial(cb)}`.
  - `language`: optional ISO-639-1 / BCP-47 language tag (e.g. `"en"`, `"es"`, `"en-US"`).
  - `prompt`: optional vocabulary or context hint (at most 1,000 characters).
  - `maxDurationMs`: optional maximum recording duration in ms (`1,000..300,000`, default `120,000`).
  - `signal`: optional `AbortSignal` to cancel capture or transcription immediately.
  - Calling `session.stop()` (or clicking **Stop** in the viewer bar, or reaching `maxDurationMs`) stops
    recording, uploads the captured audio, and resolves `session.done` with `{text, language?, durationSeconds?}`.
  - Calling `session.cancel()` (or `dictation.stop()`) stops the microphone immediately without uploading
    and rejects `session.done` with `aborted`.
- `transcribe(audio, options?)` transcribes an existing audio `Blob` or `File` (`audio/webm`, `audio/ogg`,
  `audio/wav`, `audio/mpeg`, `audio/mp4`, `audio/flac`, `audio/aac`, `audio/opus`) with optional
  `{language?, prompt?, signal?}` and resolves `{text, language?, durationSeconds?}`.
- `stop()` cancels any active live dictation session immediately.
- Rejects `not_granted` (viewer denied or revoked consent, or denied browser mic prompt), `invalid_argument`,
  `unavailable` (no transcription endpoint configured, no mic, or capability removed), `rate_limited`
  (a mic session is already active, or at most 2 concurrent transcriptions per viewer), `timeout`,
  `aborted`, `upstream_error`, or `revoked`.

Limits: 25 MiB audio upload, 1,000 prompt characters, 5-minute max live recording duration, 90 s
transcription timeout, 1 live mic session per view, and 2 concurrent transcription requests per viewer.

## Device sensors (`camera`, `location`, `screen`, `motion`)

All four device sensor capabilities keep the sandboxed iframe isolated from hardware (the content port
sends `Permissions-Policy: camera=(), microphone=(), geolocation=(), display-capture=(), accelerometer=(), gyroscope=(), magnetometer=()`).
The viewer shell owns all capture behind per-(viewer, artifact) consent, displays a visible active
sensor indicator with a **Stop** button in the viewer top bar while any stream or watch is active, and
releases hardware immediately on stop, reload, version change, tab close, access loss, or consent revocation.
Declare each as `true` or `{}` (e.g. `{"camera": true, "location": {}}`). Each requires the declaration
on both the viewed and current versions and resolves `null` on exported copies and for agent tokens.

### `camera`
- `photo(options?)` captures one frame and releases the camera immediately, resolving `{blob, width, height, contentType, timestamp}`.
  Options: `{facingMode?: "user" | "environment", maxWidth?: 64..1920, maxHeight?: 64..1920, format?: "jpeg" | "png" | "webp", quality?: 0.1..0.95, signal?}`.
- `stream(options?)` opens a live camera frame stream (`fps?: 1..15` default `5`, `maxDurationMs?: 1000..600000` default `300000`, plus photo options; at most 1 active stream per view) and resolves `{active, done, onFrame(cb), stop()}`.
- `stop()` stops any active camera capture or stream immediately.

### `screen`
- `capture(options?)` asks the viewer to pick a screen, window, or tab, captures one frame, and releases capture immediately, resolving `{blob, width, height, contentType, timestamp}`.
  Options: `{maxWidth?, maxHeight?, format?, quality?, signal?}`.
- `stream(options?)` opens a live screen frame stream (`fps?: 1..10` default `2`, `maxDurationMs?: 1000..600000` default `300000`, plus capture options; at most 1 active stream per view) and resolves `{active, done, onFrame(cb), stop()}`. Stops automatically when the viewer clicks **Stop** in the viewer bar or the browser's own **Stop sharing** button.
- `stop()` stops any active screen capture or stream immediately.

### `location`
- `current(options?)` reads the viewer's current position once and resolves `{latitude, longitude, accuracy, altitude, altitudeAccuracy, heading, speed, timestamp}`.
  Options: `{highAccuracy?: boolean, timeoutMs?: 1000..60000, maximumAgeMs?: 0..300000, signal?}`.
- `watch(cb, options?)` watches position updates continuously (at most 1 active watch per view; options add `onError?`) and resolves `{active, stop()}`.
- `stop()` stops any active location watch or pending read immediately.

### `motion`
- `watch(cb, options?)` watches throttled device motion and orientation updates (`rateHz?: 1..60` default `20`, `onError?`, `signal?`; at most 1 active watch per view), passing `{acceleration, accelerationIncludingGravity, rotationRate, orientation, interval, timestamp}` and resolving `{active, stop()}`.
- `stop()` stops any active motion watch immediately.

Aborting `options.signal` on an active `camera`/`screen` stream rejects `done` with `aborted`. Sensor
calls reject with `not_granted` (viewer denied/revoked consent or browser permission),
`invalid_argument`, `unavailable`, `rate_limited`, `timeout`, `aborted`, or `revoked`.

## `permissions`

Built in, and never declared. Capabilities that ask the viewer before running (`sample`, `tts`,
`dictation`, `camera`, `location`, `screen`, and `motion`) report `"prompt"`, `"granted"`, or
`"denied"`; other served capabilities report `"granted"`; unserved capabilities report `"unavailable"`.

- `state()` resolves an object of every served name mapped to its state; `state(name)` resolves that
  name's state.
- `request(names?)` asks the viewer for consent for any named capability currently in `"prompt"` state
  (showing the viewer shell's consent dialog), and resolves the resulting state map.
- `manage()` opens the viewer shell's **Permissions** dialog for this page and resolves when it closes
  (rejects `unavailable` on exported copies where no viewer dialog exists).

## `files`

Read-only access to a server-configured directory alias (`FOLIO_FILES_ROOTS`), gated by explicit
per-artifact viewer consent. Declare `{"files": {"root": "<alias>", "path"?: "<relative-subpath>"}}`.
Host filesystem paths are never revealed; paths are always relative to the declared root/subpath;
symlinks escaping the root and sensitive files (`.env`, `.git`, `*.key`, `*.pem`, SSH keys) are always
blocked.

- `info()` resolves `{root, path, readOnly: true}`.
- `list(path?)` resolves `{path, entries: [{name, path, kind, size, modifiedAt}], truncated}` (up to 200 entries).
- `stat(path?)` resolves `{path, kind, size, modifiedAt}`.
- `read(path)` resolves `{path, text, size, modifiedAt}` for UTF-8 text files up to 1 MiB (rejects binary files with `unsupported_type`).
- `search(query, {path?, maxResults?, caseSensitive?}?)` resolves `{matches: [{path, line, column, preview}], truncated, filesSearched}` (up to 500 files, depth 8, 256 KiB per file, 200 matches).

## `mcp`

Brokered calls to admin-configured MCP servers (`FOLIO_MCP_SERVERS`), gated by explicit per-artifact
viewer consent. Declare `{"mcp": {"servers": {"<name>": ["toolA", "toolB"]}}}` with explicit,
non-wildcard tool names.

- `servers()` resolves `{servers: [{name, tools, configured, remote}]}` for the intersection of viewed and current version allowlists.
- `listTools(server)` resolves `{server, tools: [{name, description, inputSchema}]}` filtered strictly to this page's allowlisted tools.
- `call(server, tool, args?)` invokes an allowlisted tool and resolves `{content, structuredContent?, isError}` (30s timeout, max 2 concurrent calls per viewer, 128 KiB args cap, 512 KiB result cap).

## Names TraceFolio does not serve

`comments` resolves `null`. It may be declared, and the declaration is kept with the version, but it
does nothing. TraceFolio's viewer has comments of its own (see [Comments](README.md#comments)), but a
page cannot read, post or open them.

`desktop` may not be declared: declaring it refuses the publish.

## `localStorage` and `sessionStorage`

A page in TraceFolio's viewer runs in a sandbox where the browser's own storage would throw, so TraceFolio puts
its own `localStorage` and `sessionStorage` in their place before the page's scripts run. They behave
like the browser's (`getItem`, `setItem`, `removeItem`, `clear`, `key`, `length`, and reading or
setting items as properties), with these differences:

- TraceFolio keeps them on the server, per person and artifact. Nobody else who opens the page sees yours.
- A change is saved about 300 ms after the last one, by key, so two open views of the page do not erase
  each other's keys. Another view sees the change when it next loads; there are no `storage` events.
- Each area holds up to 5 MiB, counted as a browser counts it. `setItem` past that throws a
  `QuotaExceededError`.
- `sessionStorage` belongs to the browser tab, and is dropped a day after its last change. A page that
  navigates to another of its own files starts that file with an empty `sessionStorage` that is not
  saved.
- `Storage.prototype` methods called on them directly throw; call the methods on the objects.

## What else a page sees

- **New versions.** When anyone publishes a new version, every open view that shows the current
  version reloads onto it, except the view whose own page made it with a files publish (that page keeps
  running). Before reloading, TraceFolio asks the page to save its storage and waits up to one second. A view
  showing an older version stays where it is.
- **Live data.** `db` changes reach other open views as they happen, through their listeners.
- **Losing access.** If the viewer loses access while the page is open, calls reject `revoked`. If the
  artifact's sharing changed, the page also closes.
- **Links.** A click on a link to another site is handed to the viewer, which asks before opening it in
  a new tab. The page's own files and `#` links behave as usual.
- **Workers.** `new Worker(url)` for one of the page's own scripts works. Module workers do not.
- **WebRTC.** `RTCPeerConnection` and its relatives are removed from the page's window.
- **Comment pins.** For a viewer who can comment, TraceFolio draws the numbered pins of the open
  comment threads in one element it adds to the page's root element, inside a closed shadow root.
  While the viewer is in comment mode, the page's own listeners hear no pointer, mouse or touch
  events, and the next click picks a spot instead of reaching the page. The page is never told what
  a comment says or who wrote it.
- **Exports.** A PDF, PNG or Markdown export runs the page as the person exporting. Reads work and see
  the data as it is at that moment; every write (`db`, assets, publishing, storage) is refused with
  `not_granted`, live listeners hear no changes, and `use("room")`, `use("sample")`, `use("tts")`, `use("dictation")`, `use("files")`, `use("mcp")`, and device sensors (`camera`, `location`, `screen`, `motion`) resolve `null`. `publish`, `edit` and `sync` reject `not_granted`.
