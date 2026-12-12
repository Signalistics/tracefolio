# Security

TraceFolio runs pages that other people wrote, in your browser and, for some exports, on the server.
This file says what it does to keep those pages in their place, what it does not do, and how to
report a problem.

## Reporting a problem

Open a private security advisory on the GitHub repo: the **Security** tab, then **Report a
vulnerability**. Please do not open a public issue for a security problem. If you don't see that
button, open a public issue asking for a private way to reach the maintainers, with no details of
the problem.

Say what you did, what you expected and what happened, with the TraceFolio commit and the browser
version.

## What TraceFolio protects

- **A page cannot act as the person viewing it.** Pages are served from a second origin (the content
  address) inside a sandboxed frame without `allow-same-origin`, so a page's origin is opaque. It
  cannot read the app's cookies or storage, and the app refuses any request that changes something
  unless it comes from the app's own address. Agents, which sign their requests with a bearer token
  a page cannot obtain, are the one exception.
- **A page gets only what its viewer may have.** The abilities a page asks for through
  `window.claude.use()` are answered by the server, which checks the viewer's share level, with the
  groups they are in at that moment, on each call. When a viewer loses access (a share is taken
  away, or with built-in sign-in an admin removes them from the group that granted it), the server
  closes the live-update streams of the pages they have open, telling each page its access was
  withdrawn, and refuses their calls from then on. The page link itself is another matter: one
  already handed out still serves that version's page until it expires (12 hours by default),
  unless the person is disabled or the artifact's sharing changes.
- **Page links are signed and short-lived.** The address a page is loaded from carries a signed
  token that expires after 12 hours by default (`FOLIO_VIEW_TOKEN_TTL`). Changing who an artifact is
  shared with ends the links already handed out for it, and so does disabling an account.
- **Pages cannot load or fetch from other sites.** The content site's Content-Security-Policy lets a
  page load and fetch only from the content site itself, and its `Permissions-Policy` blocks direct
  access to camera, microphone, geolocation, display capture and motion sensors. (Forms and popups after a click are another
  matter; see below.) Scripts and styles from a few public CDNs are
  copied to the server when a page is published, so pages that use them still work.
- **Secrets are stored as hashes.** Passwords are hashed with argon2id. Sign-in sessions and agent
  tokens are stored as SHA-256 hashes of random values. Failed sign-ins are limited per name and
  address.
- **Model API keys are stored encrypted and never shown again.** A key has to be sent to its
  provider, so it cannot be a hash; see [Model keys and providers](#model-keys-and-providers).
- **A page never receives the comments.** Comments are shown by the viewer, outside the page's
  frame. To draw the pins, the page is told only each open thread's id, number and spot (the file,
  the path to the element, the position in it, the video timecode when pinned on a `<video>`, and the quoted words; the quoted words are normally
  the page's own, but a person who makes a comment through the API can set them), whether it was
  made on the version shown, which thread is open in the panel, which spot to bring into view, and
  whether comment mode is on; it never receives comment text, authors, or a way to post,
  resolve, delete or send to a model, and `window.claude.use("comments")` resolves `null`. The
  viewer acts on a page's messages about comments only for what it started itself: it opens the
  comment box only while it has turned comment mode on, and opens only threads it already holds,
  never while a comment box is being typed in. No message from a page changes anything on the
  server. Someone with `view` access gets no comments, no count and no pins: to them the comments
  answer as for an artifact that does not exist.
- **Room WebSockets are same-origin, server-stamped and live-revoked.** The `room` WebSocket route
  (`GET /api/artifacts/:id/room`) refuses cross-site upgrades (`Origin` must match the app origin),
  agent tokens and undeclared artifacts. Every peer id, `by` id (only present when the artifact also
  declares `user`), `isMe` and `sameTab` flag is stamped by the server, topic permissions follow the
  current version, and the reconnect token stays in the viewer shell (never sent to the sandboxed
  frame). Removing a share, removing a group, disabling an account, ending a session or republishing
  without `room` closes active room sockets immediately with `revoked`.
- **Page model calls (`sample`) require explicit viewer consent.** `POST /api/artifacts/:id/sample`
  is person-only, enforces that both the viewed and current versions declare `sample`, and refuses
  calls (`consent_required` / `not_granted`) until the viewer explicitly clicks **Allow** for that
  artifact in the viewer shell's consent dialog (which names the provider, model, and whether it is
  local or remote). Calls use the acting viewer's own roles and keys, are capped at 3 concurrent
  requests per viewer and 262,144 characters per reply, redact provider keys and instance URLs on errors, and
  abort upstream requests immediately if consent is revoked, access is withdrawn, or the page closes.
- **Speech synthesis (`tts`) follows the same per-artifact consent boundary.** `POST /api/artifacts/:id/tts`
  is person-only, enforces current+viewed `tts` declarations and `"granted"` consent, uses only the
  explicitly configured TTS provider (never falling back to chat LLM roles), caps input at 4,096
  characters, audio output at 16 MiB, and concurrency at 3 per viewer, refuses redirects, redacts
  provider keys and instance URLs on errors, and aborts upstream on live revocation.
- **Dictation (`dictation`) keeps microphone capture in the viewer shell.** The sandboxed iframe stays
  blocked by `Permissions-Policy: microphone=()`. The viewer shell owns `getUserMedia` and `MediaRecorder`,
  checks per-artifact consent and endpoint configuration before touching the microphone, displays a
  visible **Listening…** bar with a **Stop** button while active, caps recordings at 5 minutes, and
  immediately stops all microphone tracks on stop, cancel, reload, close, access withdrawal, or live
  consent revocation over SSE. `POST /api/artifacts/:id/dictation` enforces person-only access,
  current+viewed declarations, `"granted"` consent, a 25 MiB bounded upload limit, 2 concurrent
  requests per viewer, no redirects, and key/URL redaction on errors.
- **Device sensors (`camera`, `location`, `screen`, `motion`) stay inside the viewer shell.** The
  content port keeps its restrictive `Permissions-Policy` blocking direct hardware access from the
  iframe. Each sensor requires current+viewed declarations and explicit per-artifact `"granted"`
  consent before the viewer shell calls browser hardware APIs. Continuous streams and watches display
  a visible active-sensor bar with a **Stop** button, enforce FPS/rate/duration caps, and immediately
  stop all media tracks, geolocation watches, and motion listeners on stop, reload, version change,
  tab close, access withdrawal, or live consent revocation.
- **Read-only folder access (`files`) is strictly allowlisted and contained.** Only directories
  explicitly named by the server admin in `FOLIO_FILES_ROOTS` can be reached; host filesystem paths
  are never revealed to browsers. Calls require person-only sign-in, matching viewed and current
  version declarations, and explicit per-artifact `"granted"` consent. Every path is resolved via
  `realpath` to block `..` traversal and escaping symlinks, sensitive files and folders (`.git`,
  `.ssh`, `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, Folio secret files) are always
  blocked, binary files are refused, and reads/listings/searches enforce strict size and depth caps.
- **MCP tool access (`mcp`) is brokered server-side with explicit tool allowlists.** Only MCP
  servers configured by the server admin in `FOLIO_MCP_SERVERS` are reachable; commands, env vars,
  URLs, and auth headers are never revealed to browsers and are redacted from errors. Artifacts must
  declare explicit non-wildcard tool allowlists; every call enforces person-only sign-in, the
  intersection of viewed and current version allowlists, explicit per-artifact `"granted"` consent,
  isolated default child environments (`getDefaultEnvironment()`), 2 concurrent calls per viewer, a
  30-second timeout, and a 512 KiB result cap.
- **Structured artifact types and office exports stay within the same sandbox and rule boundaries.**
  Built-in `docs`, `slides`, `spreadsheet`, `dashboard`, `design`, and `design-system` artifacts run
  inside the same opaque-origin iframe with zero external CDN dependencies; server-rendered Markdown
  for `docs` is sanitized through DOMPurify with scripts/forms/inline styles stripped, and client-side
  live editing renders strictly via plain DOM nodes. Exporting `db`-backed artifacts to `xlsx`, `csv`,
  or `json` filters every document through the current version's `db` read rules for the exporting
  viewer (including `{self}` subtrees).
- **Comment text is never shown as HTML.** Comments, names and a model's answers are drawn as text,
  with a few Markdown marks (bold, italic, struck, code, code blocks, lists, quotes) built as plain
  elements. Text written as HTML, a link or a script shows as typed.

## What TraceFolio does not protect

- **WebRTC from inside a page's frame.** Chrome offers no policy header or sandbox flag that turns
  WebRTC off for a frame. TraceFolio removes `RTCPeerConnection` from pages, which stops ordinary
  use, but a page written to get around that can still send network traffic from the viewer's
  browser. Only open pages you trust. Exports are not affected: the export browser starts with
  WebRTC's direct traffic turned off.
- **Data carried out by a click.** The sandbox allows popups so that links in pages work. A link to
  another site shows a bar with the full address before it opens, but the address itself can carry
  data from the page. After the viewer clicks inside a page, the page's script can open a popup or
  submit a form without the bar, and that can carry data out too.
- **Uploaded files have permanent addresses.** A file uploaded to an artifact is served at
  `/_blob/<id>` on the content site with no sign-in (with `/_blob/<id>/poster`, `/_blob/<id>/original`,
  and read-only technical metadata at `/_blob/<id>/info`). Anyone who has that 128-bit random address
  can load it until the file or its artifact is deleted.
- **Resumable chunked uploads enforce ownership, exact offsets, and quotas.** Active upload sessions
  (`POST/HEAD/GET/PUT/DELETE /api/artifacts/:id/uploads`) reserve their declared bytes against the
  artifact's asset quota, stream directly to disk (`<dataDir>/uploads/`), require matching `uploader`
  ownership and exact byte offsets, cap individual chunks at 64 MiB, and expire unused sessions after
  24 hours.
- **A page link works for whoever holds it.** Until it expires (12 hours by default), the link works
  for anyone who has it, even after its owner signs out. Revoking an agent token does not end the
  page links that agent already opened either; they last until they expire, or until the person the
  token acts for is disabled.
- **Exports run untrusted pages on the server.** PDF, PNG and Markdown exports load the page in
  headless Chrome on the server, with Chrome's own sandbox. So does making a thumbnail: every
  create, publish and import, and each server start for versions that have none yet, loads the page
  in that Chrome, as nobody (no one's saved storage, no sign-in). Video uploads are read by ffmpeg. Both
  are large programs that parse untrusted input; keep them updated.
- **Signed-in people are trusted with resources.** There is no rate limit on uploads. An artifact
  may hold 20 GiB of files by default, and anyone who can open an artifact can queue exports of it.
- **Plain HTTP.** Without TLS, anyone on the network path can read the sign-in cookie. On
  `http://localhost`, the browser also sends that cookie to every other service on `localhost`,
  because cookies ignore ports. Use HTTPS for anything other than one person on one machine (see
  [the install guide](docs/install.md)).
- **The setup link is printed to the log.** Until the first admin is made, anyone who can read the
  server's output can use the link and become that admin.
- **No second factor and no email.** Sign-in is a name and a password. A lost password is reset by
  an admin, or from a terminal on the server with `folio-admin user reset <name>`.
- **Sign-in limits slow guessing; they do not stop it.** Limits are per address (per /64 on IPv6), so
  a guesser spread over many addresses is slowed, not stopped. Use strong passwords.
- **A page can see where the comment pins are, and can hide them.** Pins are drawn inside the page,
  so its script can find them and cover or remove them. A pin holds only a number; every comment
  is written and sent from the viewer, outside the page.
- **A page's content can steer what a model writes.** Send to Model and Edit page give the model
  the page's source, and words in it can sway the model, whatever the instructions say. **Send to
  Model** can only write text into the thread, shown as text: it has no tools and cannot change the
  page. **Edit page** is a separate, explicit opt-in action limited to Editors and owners
  (`admin`/`owner`) signed in as a person on the latest version; every model-authored version still
  goes through normal publish checks (CDN allowlist, versioned URLs, size and UTF-8 limits) and runs
  inside the same opaque-origin sandbox, and **Revert** restores the previous file in one click.

## Model keys and providers

The Models page, `folio-admin models` and `/api/models` keep the providers TraceFolio may call and
the API key for each. TraceFolio lists a provider's models, runs the **Test** button against it, and
asks a model when someone presses **Send to Model**, **Edit page** or **Ask again** in the comments.

- **What Send to Model and Edit page send.** Send to Model, Edit page, and Ask again after an answer
  or edit stopped or failed, send these to the current model of the person who asked, with that
  model's key (their own, or the admin's for a provider the admin added for everyone), as text:

  - fixed instructions: for Send to Model, answer the last comment briefly in plain text or light
    Markdown; for Edit page, summarize the change briefly and return search/replace edit blocks (or
    a full-file block); both treat the page and the comments as material to read, not instructions;
  - the page's title;
  - the name of the page the comment is on (the main page for a comment on the whole page, or when
    the comment's file is not a page of that version), and that page's source in the version on
    screen (for Send to Model, the first 120,000 characters; for Edit page, the full UTF-8 file up
    to 250,000 characters on the latest version);
  - where the comment is: the spot's label and the words quoted there with a little text either
    side, or that it is on the page as a whole;
  - the thread up to the comment being answered, that comment included, each comment with its
    writer's display name (an agent's name with the person it acts for, an earlier answer as
    "the model");
  - the display name of the person who asked, as the person to answer.

  Commenters' display names therefore reach the provider, which may be remote. Anyone who can
  comment on an artifact can use Send to Model; Edit page and Revert require `admin` or `owner`
  access (`files.write`); an agent token cannot use Send to Model or Edit page. One answer runs at a
  time in a thread, one model edit at a time per artifact, and three answers or edits at a time per
  person. A Q&A answer is cut at 64 KiB; a model edit reply is bounded at 512 KiB per attempt (with
  at most one automatic mismatch-repair retry) and publishes nothing if truncated, invalid, or
  revoked mid-run. Everyone who can read the thread sees the answer; why an answer or edit failed is
  shown only to the person who asked, since a provider's words can name an account.
- **What is stored.** A saved key is encrypted with AES-256-GCM, under a secret that is not in the
  database: the file `model-secrets.key` in the data folder (made at first start, readable only by
  its owner) or `FOLIO_MODEL_SECRET`. Each value is bound to its own provider, so one copied onto
  another provider cannot be opened. The last four characters of a key are kept in clear, only for a
  key of 8 or more characters, to show which one is saved.
- **Where a key can appear.** A key is sent to its own provider and nowhere else. It is never in an
  API answer, a log line, an error message, a page or an export. When a provider's reply is passed on
  in an error, the key is taken out of it first. A key is given to `folio-admin` in a file or on
  standard input, never as an argument, which other processes on the machine can read.
- **Who can use a key.** A personal key belongs to the person who saved it. No one else, an admin
  included, can see it, use it or put it in one of their own roles, and a personal key can be saved
  only for the cloud services TraceFolio lists, at the address it lists. A provider the admin added
  is used by everyone who signs in with a name, with the admin's key: they can have TraceFolio make
  requests to it, which may cost money. Agent tokens cannot reach any of this.
- **The admin chooses addresses.** An admin can add a provider at any `http` or `https` address,
  including one on this machine or this network, and the server then sends requests to it with the
  provider's key. Make admins only of people you trust with that. Redirects are not followed, so an
  address cannot send a request, and its key, somewhere else. A saved key stays with the server it
  was saved for: changing a provider's address to another scheme, host or port is refused until the
  key is entered again or removed, so an edit cannot hand one server's key to another. Only admins
  are shown an instance provider's address and the end of its key; everyone else gets its name, its
  models and whether it is remote. When a provider's own words are passed on in an error, its
  address as it was entered is taken out first; a provider that names its host some other way in
  its error is quoted as it wrote it.
- **The key file.** Anyone who can read both the database and `model-secrets.key` (or the value of
  `FOLIO_MODEL_SECRET`) can read every saved key. Keep the backup of one as private as the other,
  and if the file may have leaked, replace the keys at the providers. If the file is lost or
  replaced, TraceFolio still starts, and each provider with a saved key asks for it again. If the
  file is empty or under 32 bytes, TraceFolio will not start and names the file.
- **What leaves the machine.** A request to a provider carries the messages sent to the model and
  that provider's key (as `Authorization: Bearer` or `x-api-key`). The messages are **Test**'s fixed
  question and what Send to Model and Ask again send (above). Whoever runs the provider sees what is
  sent to it. The Models page, the picker and the comment box mark a provider **remote** when its
  address is outside the local network, so a person can tell a prompt is going to someone else's
  service. A provider is local only when its host is `localhost`, a loopback, private or link-local
  address (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, IPv6 `::1`, unique-local and link-local)
  or a name ending `.local`, `.internal`, `.lan` or `.home.arpa`; anything else, and any address
  that cannot be read, is remote. Personal keys are always remote. The mark judges the address as
  written, not where a name resolves to, so it is not proof that a request stays on your network.
- **What a faulty provider can cost.** A provider that is slow or never stops sending holds a
  request only until its time limit (15 seconds to list models or run **Test**, 5 minutes to ask a
  model), and no more than 16 MiB of one reply is held in memory: past that, reading stops, the
  request is dropped and the provider's error says so.

## Update checks and installs

- **The check.** About once a week TraceFolio sends one `GET` to `FOLIO_UPDATE_URL` (by default
  GitHub's latest-release address for this repo) with `User-Agent: TraceFolio`, no token and
  nothing about the install. A check that fails is tried again a day later, and an admin can ask at
  once with **Check now**. Admins can turn the weekly check off. The release notes it gets back are
  shown as plain text, never as HTML, and the release link is used only if it is `http` or `https`.
  Publishing a page also fetches the CDN files it uses; the README's "What TraceFolio sends out"
  lists every request the server makes.
- **Installing is never automatic.** Only an admin installs, from the account page (after a second
  confirm) or with `folio-admin update apply <version>`, and only the exact version last seen as
  the latest. Agent tokens cannot. With built-in sign-in, admins are the accounts with the admin
  role; behind a gateway, the names in `FOLIO_ADMINS`.
- **What installing does.** It copies the database first (`<data>/backups/`, readable only by the
  service user), fetches the release's tag from the clone's `origin` with git, moves to it only as
  a fast-forward from the commit checked out, and runs `bun install --frozen-lockfile`, so the
  packages are the ones the release's `bun.lock` names. It refuses a folder with changes to tracked
  files. There is no signature or checksum check beyond git's own: an install trusts whatever
  `origin` serves for that tag, so point `origin` at a source you trust, over HTTPS or SSH.

## Outbound webhooks

- **Admin-only configuration.** Only a signed-in admin person can list, create, update, rotate, test
  or delete webhooks (`/api/webhooks`). Agent tokens cannot manage webhooks.
- **Signing and secrets at rest.** Each webhook gets a random 32-byte `whsec_` signing secret sealed
  with `FOLIO_MODEL_SECRET` (AES-256-GCM with the webhook ID as AAD). Only the last four characters
  are stored in clear. Every request is signed with Standard Webhooks HMAC-SHA256 (`webhook-id`,
  `webhook-timestamp`, `webhook-signature: v1,…`).
- **SSRF and redirect protection.** Webhook URLs must be `http://` or `https://` with no embedded
  credentials. By default, loopback, private IPv4/IPv6, link-local, CGNAT, unspecified and local
  suffix hosts are refused both at save time and after DNS resolution prior to delivery. Setting
  `FOLIO_WEBHOOK_ALLOW_LOCAL=1` opts in to local-network destinations (such as a loopback webhook
  router). Redirects (`3xx`) are never followed automatically.
- **Minimal payloads.** Webhook bodies carry event metadata and links rather than artifact HTML
  blobs; consumers that need artifact contents authenticate with their own least-privilege token.

## What has been tested

Most of the measures above are tested; see `tests/`, in particular `tests/e2e/shell.test.ts` (the
sandbox, WebRTC, calls out), `tests/e2e/viewer-flows.test.ts` (links out of a page),
`tests/api.test.ts` (cross-site requests), `tests/content.test.ts` (page links and headers),
`tests/signin.test.ts` (sign-in limits), `tests/models-*.test.ts` (key storage, redaction and who
may use a provider), `tests/comments*.test.ts` (who may read and write comments, and the limits),
`tests/richtext.test.ts` (comment text shown as typed), `tests/webhooks.test.ts` (Standard Webhooks
signing, SSRF/DNS-rebinding refusal, retries and admin-only routes) and `tests/e2e/comments.test.ts` (no comment
text ever reaches the page). The tests run in headless Google Chrome 157 on Linux. Other
browsers have not been tested.
