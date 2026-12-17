# TraceFolio

TraceFolio hosts HTML pages, documents, slide decks, spreadsheets, dashboards, design specs, design systems, video reviews and small web apps on a server you run. You publish a page,
create a structured document, or upload a video from the browser or the command line. TraceFolio keeps every version, lets you organize artifacts into shareable collections (folders with inherited access), share individual pages with
other people on the same server, and export as PDF, PNG, Markdown, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), CSV, JSON, CSS tokens, a single HTML file or a zip.

Each page runs in a sandbox on a second address, so a page cannot act as the person viewing it.
A page can ask for a few abilities, such as shared records, uploaded files and the viewer's name,
and gets only what that viewer is allowed. People sign in with a name and password kept by
TraceFolio, or through a login proxy you already run.

People who can comment leave comments on a spot of a page or on the page as a whole, and reply in
threads beside it. A comment can be sent to a model, which answers in the thread (or, for Editors
and owners using **Edit page**, edits the page and publishes a new version with one-click
**Revert**), or left for an agent, which finds it with the `folio` command or its MCP tools.

TraceFolio also keeps connections to AI models: the providers an admin sets up, a person's own API
keys, and the model each kind of work should use. **Send to Model** and **Edit page** in the
comments use the person's current model; see [Connecting models](docs/install.md#connecting-models).

TraceFolio is an independent project. It is not affiliated with, endorsed by or sponsored by
Anthropic. Claude and claude.ai are trademarks of Anthropic, PBC.

Pages written for claude.ai's artifact runtime (`window.claude.use()`) run on TraceFolio for the
abilities listed here. TraceFolio implements that interface independently.

## Quickstart

You need [Bun](https://bun.sh) (tested with 1.3.14). Chrome or Chromium is needed for PDF, PNG and
Markdown exports, and ffmpeg for video posters and background H.264/AAC conversion; without them the rest works.

```
git clone https://github.com/Signalistics/tracefolio.git
cd tracefolio
bun install --frozen-lockfile
bun run start
```

The server prints its addresses and a one-time setup link:

```
folio data directory: /home/<user>/.local/share/folio
folio auth: builtin
folio app: http://localhost:8796
folio content: http://127.0.0.1:8797
folio chrome: /usr/bin/google-chrome
folio video conversion: /usr/bin/ffmpeg
Set up TraceFolio: http://localhost:8796/welcome#<token>
```

Open the setup link in a browser on the same machine. Choose a name (lowercase letters, digits, `.`,
`_` and `-`, starting with a letter or digit, at most 64 characters) and a password of 10 characters
or more, click **Continue**, and you land in the gallery as the admin.

To publish from the command line, click **Account**, type a name under **Agent tokens**, click
**Make token** and copy the token. Then, in a second terminal in the same folder:

```
export FOLIO_SERVER=http://localhost:8796
export FOLIO_TOKEN=<the token>
echo '<title>Hello</title><h1>Hello</h1>' > hello.html
bun src/cli/folio.ts publish hello.html
```

It prints the new artifact's link. Open it to see the page.

TraceFolio listens on this machine only. To run it as a service, reach it from other machines over
HTTPS, or add people, read [Installing TraceFolio](docs/install.md).

## What pages can do

A page asks for an ability with `window.claude.use("<name>")` and gets `null` when it isn't available.
Every call is described in [The page API](docs/page-api.md).

| Ability | What it does |
|---|---|
| `user` | who is viewing: whether they own or may edit the page, a stable id on this page, their name and email |
| `db` | small shared records the page reads, writes and watches live, with rules for who may write what |
| `artifact` (also `self`) | the page's own title and id, other pages' titles, and saving itself as a new version |
| `assets` | upload, list and delete the page's own files |
| `downloads` | offer the viewer a file to save |
| `room` | ephemeral live presence, broadcasts and named sub-rooms between open views |
| `sample` | ask the viewer's configured AI model (with per-page consent, streaming, tiers, and vision) |
| `tts` | turn text into spoken audio via a configured speech endpoint (with per-page consent and 4-voice mapping) |
| `dictation` | capture speech via the viewer shell's microphone or transcribe audio blobs via a configured transcription endpoint (with per-page consent) |
| `camera`, `screen`, `location`, `motion` | capture camera photos/frames, screen frames, geolocation, or device motion through the viewer shell (with per-page consent and live Stop bar) |
| `files` | read-only access (`info`, `list`, `stat`, `read`, `search`) to an admin-allowlisted folder (`FOLIO_FILES_ROOTS`, with per-page consent) |
| `mcp` | brokered calls (`servers`, `listTools`, `call`) to admin-configured MCP servers (`FOLIO_MCP_SERVERS`) restricted to the page's explicit tool allowlist (with per-page consent) |
| `permissions` | check, request, and manage page permissions (`sample`, `tts`, `dictation`, device sensors, `files`, and `mcp`) |
| `localStorage`, `sessionStorage` | the browser's storage, kept on the server per person |

`comments` is not available to page scripts on TraceFolio:
it always gives `null`. The viewer itself has comments; a page cannot read or post them.

## Support

Supported: Linux, with Chrome or Chromium as the browser. Tested with Google Chrome 157. macOS
should work; Chrome is not on the `PATH` there, so set
`FOLIO_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` for exports. Other
browsers are untested.

The command, its settings and its files are named `folio` (`folio`, `folio-admin`, `FOLIO_*`).

## What TraceFolio sends out

The server makes requests of its own in these cases, and no others:

- **When a page is published, the CDN files it uses.** A page must load nothing from the internet
  when it is viewed, so the scripts, stylesheets, fonts and import maps it references on a few public
  CDNs (`cdnjs.cloudflare.com`, `cdn.jsdelivr.net/npm/`, `unpkg.com`, `cdn.tailwindcss.com`,
  `code.jquery.com`, `fonts.googleapis.com`, `fonts.gstatic.com`) are fetched at publish and stored
  with it. Each is a plain `GET` for that file, with Bun's default `User-Agent` and nothing about the
  page or who published it. A file already fetched for an earlier page is not fetched again. See
  [Limits](docs/README.md#limits) for what is and is not copied.
- **About once a week, the release check.** One `GET` to the latest-release address on GitHub
  (`FOLIO_UPDATE_URL`), with the header `User-Agent: TraceFolio`, no token and nothing about your
  install, its pages or its people. A check that fails is tried again a day later. An admin can also
  ask at once with **Check now** on the account page or `folio-admin update check`. If a newer
  release is out, admins see a notice. To turn the weekly check off, clear the weekly switch in the
  Updates section of the account page, or run `folio-admin update checks off`; **Check now** still
  works.
- **When someone lists or tests a model provider, a request to that provider.** Saving a provider or
  a personal key, **Refresh** and **Test** on the Models page each send one request to the
  provider's address: a plain `GET` for its list of models, or, for **Test**, one short fixed
  question, "Reply with the single word: ready". Both carry the provider's API key, when it has one.
  The Models page marks a provider **remote** when its address is outside the local network. See
  [Connecting models](docs/install.md#connecting-models) and
  [Security](SECURITY.md#model-keys-and-providers).
- **When someone presses Send to Model, Edit page or Ask again in the comments, a request to their
  current model.** It carries the model's key (the person's own, or the admin's for a provider the
  admin added for everyone) and, as text:

  - fixed instructions: for Send to Model, answer the last comment briefly in plain text or light
    Markdown; for Edit page, summarize the change briefly and return search/replace edit blocks (or
    a full-file block); both treat the page and the comments as material to read, not instructions;
  - the page's title;
  - the name of the page the comment is on (the main page for a comment on the whole page, or when
    the comment's file is not a page of that version), and that page's source in the version on
    screen (for Send to Model, its first 120,000 characters; for Edit page, the full UTF-8 file up
    to 250,000 characters on the latest version);
  - where the comment is: the spot's label and the words quoted there with a little text either
    side, or that it is on the page as a whole;
  - the thread up to the comment being answered, that comment included, each comment with its
    writer's display name (an agent's name with the person it acts for, an earlier answer as
    "the model");
  - the display name of the person who asked, as the person to answer.

  Nothing else sends anything to a model. See [Comments](docs/README.md#comments).
- **When an admin installs an update**, and only then: git fetches the release from the clone's
  `origin`, and `bun install --frozen-lockfile` fetches the packages its `bun.lock` names. Nothing
  is installed unless an admin says so. See [Updating](docs/install.md#updating).

## Documentation

- [Installing TraceFolio](docs/install.md): settings, running as a service, TLS, connecting models,
  backups, updates
- [Signing in through a proxy](docs/proxy-sign-in.md): gateway mode
- [Using TraceFolio](docs/README.md): the gallery, collections, sharing, comments, exports, the `folio` command,
  MCP tools, limits
- [Outbound webhooks](docs/webhooks.md): Standard Webhooks delivery for artifact and comment events
- [The page API](docs/page-api.md), with TypeScript declarations in `runtime/types/`
- [Importing artifacts from claude.ai](docs/import-from-claude.md)
- [Security](SECURITY.md): what the sandbox does and does not protect, and how to report a problem

## Running the tests

```
bun run typecheck
bun test
```

A full run also needs Google Chrome or Chromium, ffmpeg with the x264, x265, VP9 and Opus encoders,
`pdftotext` (poppler-utils), sqlite3, rsync and bash.

## Contributing

Contributions are welcome under the MIT licence. There is no contributor agreement.

## Licence

MIT, copyright Signalistics. See [LICENSE](LICENSE). The licences of the packages TraceFolio uses are
in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
