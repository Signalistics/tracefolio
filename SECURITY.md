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
  page load and fetch only from the content site itself. (Forms and popups after a click are another
  matter; see below.) Scripts and styles from a few public CDNs are
  copied to the server when a page is published, so pages that use them still work.
- **Secrets are stored as hashes.** Passwords are hashed with argon2id. Sign-in sessions and agent
  tokens are stored as SHA-256 hashes of random values. Failed sign-ins are limited per name and
  address.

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
  `/_blob/<id>` on the content site with no sign-in. Anyone who has that address can load it until
  the file or its artifact is deleted.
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

## What has been tested

Most of the measures above are tested; see `tests/`, in particular `tests/e2e/shell.test.ts` (the
sandbox, WebRTC, calls out), `tests/e2e/viewer-flows.test.ts` (links out of a page),
`tests/api.test.ts` (cross-site requests), `tests/content.test.ts` (page links and headers) and
`tests/signin.test.ts` (sign-in limits). The tests run in headless Google Chrome 157 on Linux. Other
browsers have not been tested.
