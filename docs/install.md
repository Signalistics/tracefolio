# Installing TraceFolio

This guide covers running TraceFolio for yourself on one machine, running it as a service, putting it
behind a TLS proxy, backups and updates. The commands, settings and files are named `folio`.

## What you need

- **Linux.** macOS should work but is untested.
- **[Bun](https://bun.sh).** Tested with Bun 1.3.14.
- **Chrome or Chromium**, for PDF, PNG and Markdown exports and for the thumbnails on gallery cards. Tested with Google Chrome 157.
  Without one, everything else works, those exports answer `no_browser`, and there are no thumbnails. On macOS, Chrome is not on the `PATH`, so set
  `FOLIO_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`.
- **ffmpeg** (with the `ffprobe` that comes with it), for videos. Without it, videos are kept as
  uploaded, with no poster frame.
- **sqlite3** and **rsync**, only for the backup script.

## First start

```
git clone https://github.com/Signalistics/tracefolio.git
cd tracefolio
bun install --frozen-lockfile
bun run start
```

TraceFolio prints where it keeps its data, its two addresses, the programs it found, and a setup link:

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
`_` and `-`, starting with a letter or digit, at most 64 characters) and a password of 10 characters or more, click **Continue**, and you are signed in as
the first admin. The link works once. Until it is used, a new one is printed at every start and the
older ones stop working.

The link is printed wherever the server's output goes, such as the service log. Anyone who can read
that output can use the link, so make the first admin soon after the first start.

Stop the server with Ctrl+C. It also stops cleanly on SIGTERM.

## The two addresses

TraceFolio serves two sites:

- **the app** (`FOLIO_PUBLIC_APP_ORIGIN`): the gallery, the viewer, sign-in and the API;
- **the content site** (`FOLIO_PUBLIC_CONTENT_ORIGIN`): the pages themselves.

They must be different origins. A page is code someone else wrote, and the browser keeps it away
from the app only because it comes from another origin. Never serve both from one origin, for
example with a path for the content. Both must also be `https`, or both `http`: the browser refuses
an `http` page framed in an `https` app. TraceFolio will not start if the two are the same origin or
mix `https` and `http`.

Always open the app at its own address. If you open it at another address that reaches the same
server (`http://127.0.0.1:8796` when the app address is `http://localhost:8796`), the page loads but
every change is refused with "open TraceFolio at http://localhost:8796".

Three layouts work:

1. **One machine, no proxy.** The defaults: `http://localhost:8796` and `http://127.0.0.1:8797`. Only
   that machine can reach them. On plain-HTTP `localhost`, the browser sends TraceFolio's sign-in
   cookie to every service on `localhost`, because cookies ignore ports. That is fine for one person
   on their own computer. Otherwise, use HTTPS and two host names.
2. **One host name, two ports, behind a TLS proxy**, for example `https://folio.example.com` and
   `https://folio.example.com:8443`. Works, but both share the host's cookies; the proxy must drop
   the `Cookie` header on the content site.
3. **Two host names behind a TLS proxy**, for example `https://folio.example.com` and
   `https://content.example.com`. Recommended for anything that faces the internet. If you can, put
   the content site under a different registered domain, so it shares no cookies with the app at all.

## Settings

All settings are environment variables. Bun also reads a `.env` file (`NAME=value` lines) from the
folder you start it in; `.env` is ignored by git. That suits a quick try on a laptop. `folio-admin`
does not read it unless it is run from that same folder, so for anything lasting, put settings in a
settings file (see [Running as a service](#running-as-a-service)), which the service and
`folio-admin` both read.

| Setting | Default | What it does |
|---|---|---|
| `FOLIO_AUTH` | `builtin` | How people sign in: `builtin` (names and passwords kept by TraceFolio) or `gateway` (a proxy in front signs them in; see [Signing in through a proxy](proxy-sign-in.md)). |
| `FOLIO_GATEWAY_KEY` | none | Gateway mode only, and required there: the shared secret the proxy sends. |
| `FOLIO_TRUST_PROXY` | unset | `1`: a proxy in front adds `X-Forwarded-For`, and sign-in limits use the address it adds. `0`: use the connection's address. Required in builtin mode when the app address is not on this machine (see below). |
| `FOLIO_APP_PORT` | `8796` | The app's port on 127.0.0.1. |
| `FOLIO_CONTENT_PORT` | `8797` | The content site's port on 127.0.0.1. |
| `FOLIO_PUBLIC_APP_ORIGIN` | `http://localhost:<app port>` | The app's address as browsers see it. |
| `FOLIO_PUBLIC_CONTENT_ORIGIN` | `http://127.0.0.1:<content port>` | The content site's address as browsers see it. |
| `FOLIO_DATA` | `$XDG_DATA_HOME/folio`, else `~/.local/share/folio` | The data folder. |
| `FOLIO_TOKEN_SECRET` | the file `token-secret` in the data folder | Signs page links. At least 32 bytes when set. |
| `FOLIO_ID_SECRET` | the file `id-secret` in the data folder | Derives the id each person has on each page. At least 32 bytes when set. Never change it (see Backups). |
| `FOLIO_MODEL_SECRET` | the file `model-secrets.key` in the data folder | Seals the model API keys saved in TraceFolio. At least 32 bytes when set. If it is lost or changed, the saved keys cannot be read and must be entered again; nothing else is affected. |
| `FOLIO_CHROME` | the first of `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser` on the `PATH` | The browser used for exports and thumbnails. |
| `FOLIO_EXPORT_BROWSER_IDLE_MS` | `60000` | How long the export browser stays open with no exports, in milliseconds. |
| `FOLIO_VIEW_TOKEN_TTL` | `43200` | How long a page link lasts, in seconds (12 hours). |
| `FOLIO_LIMIT_PAGE_BYTES` | `16777216` (16 MiB) | Largest page file. |
| `FOLIO_LIMIT_TEXT_BYTES` | `16777216` (16 MiB) | Largest text file. |
| `FOLIO_LIMIT_BINARY_BYTES` | `15728640` (15 MiB) | Largest other file. |
| `FOLIO_LIMIT_VIDEO_BYTES` | `4294967296` (4 GiB) | Largest video. |
| `FOLIO_LIMIT_FILES_PER_VERSION` | `511` | Files in one version. |
| `FOLIO_LIMIT_ASSET_FILES` | `1000` | Uploaded files per artifact. |
| `FOLIO_LIMIT_ASSET_BYTES` | `21474836480` (20 GiB) | Uploaded bytes per artifact. |
| `FOLIO_UPDATE_URL` | `https://api.github.com/repos/Signalistics/tracefolio/releases/latest` | Where the weekly update check asks for the latest release (a GitHub-shaped "latest release" address). See [Updating](#updating). |
| `FOLIO_ADMINS` | none | Gateway mode only: the names that are admins (they see and manage updates, models and webhooks), comma-separated with no spaces. With built-in sign-in, admins are the accounts with the admin role. See [Updating](#updating). |
| `FOLIO_WEBHOOK_ALLOW_LOCAL` | `0` | Set to `1` to allow outbound webhooks to deliver to loopback and private-network addresses (such as a local webhook router). Off by default so webhooks cannot probe internal services. See [Webhooks](webhooks.md). |
| `FOLIO_FILES_ROOTS` | none | Read-only directories exposed to artifacts that declare the `files` capability, as JSON (`{"docs":"/srv/docs"}`) or comma-separated `alias=/abs/path` pairs. Viewers must still grant per-artifact consent before a page reads any file. |
| `FOLIO_MCP_SERVERS` | none | Admin-configured MCP servers reachable by artifacts that declare the `mcp` capability, as JSON mapping server names to `{"command":"...","args":[...]}` (stdio) or `{"url":"https://...","headers":{...}}` (Streamable HTTP). Artifacts must declare explicit tool allowlists and viewers must grant consent. |

Settings are checked at start. A number, mode, address or secret that is not valid stops the server
with a one-line message that names the setting (`folio: FOLIO_AUTH must be "builtin" or "gateway", got "ldap"`).

The server always listens on 127.0.0.1. To reach it from other machines, put a reverse proxy in
front (see [Behind a TLS proxy](#behind-a-tls-proxy)).

## Running as a service

`examples/folio.service` is a systemd unit. Copy it to `/etc/systemd/system/folio.service` and replace
its three placeholders: the user it runs as, the folder you cloned into, and the full path of `bun`
(`command -v bun`).

Settings go in `/etc/folio/folio.env`. It can hold secrets such as `FOLIO_GATEWAY_KEY`, and the
server listens on 127.0.0.1, so any local user who could read that key could sign in as anyone.
Make the folder and the file readable only by root and the service user's group (`<user>` is the
account the service runs as; most systems give it a group of the same name). This is for the first
time only: the second line makes an empty file, and would replace one you already have.

```
sudo install -d -m 750 -o root -g <user> /etc/folio
sudo install -m 640 -o root -g <user> /dev/null /etc/folio/folio.env
sudoedit /etc/folio/folio.env
```

If the file already exists, fix its owner and mode instead:

```
sudo chown root:<user> /etc/folio/folio.env
sudo chmod 640 /etc/folio/folio.env
```

Write one `NAME=value` per line, with no quotes, no `$` and no `export`: systemd and the
`folio-admin` wrapper read the file in different ways, and only plain lines mean the same to both.
Then:

```
sudo systemctl daemon-reload
sudo systemctl enable --now folio
journalctl -u folio | grep "Set up TraceFolio"
```

The last line finds the setup link on the first start.

## Behind a TLS proxy

`examples/caddy.example` is a [Caddy](https://caddyserver.com) configuration for the two-host-name
layout. Caddy gets certificates by itself when both names point at the machine and ports 80 and 443
are reachable. Any reverse proxy works if it:

- sends each name to its port on 127.0.0.1;
- removes the `Cookie` header on the way to the content site;
- appends the client's address to `X-Forwarded-For` (TraceFolio reads the last entry).

Then tell TraceFolio its public addresses, in `/etc/folio/folio.env`:

```
FOLIO_PUBLIC_APP_ORIGIN=https://folio.example.com
FOLIO_PUBLIC_CONTENT_ORIGIN=https://content.example.com
FOLIO_TRUST_PROXY=1
```

In builtin mode with an app address that is not on this machine, TraceFolio will not start until
`FOLIO_TRUST_PROXY` is set. With `1`, sign-in limits count each client separately. Without a proxy
that sets `X-Forwarded-For`, use `0`, and every client then shares one address's limits.

With an `https` app address, the sign-in cookie is `Secure` and named `__Host-folio_session`.

## People and folio-admin

In builtin mode, the admin adds people on the **People** page (the gallery's **People** link). Adding
someone gives you a link to pass on; it lets them set their password, works once and lasts 7 days. A
password reset is the same kind of link. Nothing is emailed. There is no open sign-up.

`folio-admin` does the same from a terminal on the server, with the database opened directly. It
must see the same settings as the server: with other settings it opens another data folder (an
empty one, made on the spot) and its commands seem to work there while the server never sees them.
Run it through the wrapper `examples/folio-admin`, which loads the same settings file as the service
(`/etc/folio/folio.env`), so it finds the same data folder and secrets. If the service uses another
file, name it with `FOLIO_ENV_FILE`, for example `FOLIO_ENV_FILE=/srv/folio/folio.env folio-admin user list`.
That file must be the plain `NAME=value` lines described above. A `.env` file in the clone is read
only when you run `folio-admin` from the clone folder. Every run first prints the data folder and
sign-in mode it is using (`data: <folder>  auth: <mode>`, on stderr); check that they are the
server's. `folio-admin` stops on the same setting errors as the server, so the settings file must be
complete (with `FOLIO_TRUST_PROXY` behind a proxy, for example). From the clone folder, link it onto
your `PATH`:

```
mkdir -p ~/.local/bin
ln -s "$PWD/examples/folio-admin" ~/.local/bin/folio-admin
```

Run it as the user that owns the data folder:

```
folio-admin user add <name> [--admin] [--adopt]   # prints a link that sets their password
folio-admin user reset <name>                     # prints a new link; older links stop working
folio-admin user list
folio-admin user disable <name>                   # signs them out; their links stop working
folio-admin user enable <name>
folio-admin user role <name> admin|member
folio-admin token create <name> --for <user>      # an agent token, printed once
folio-admin token list
folio-admin token revoke <name>
folio-admin artifacts transfer <from> <to>        # hand one person's artifacts to another
folio-admin purge                                 # empty the trash now
```

Accounts are disabled, never deleted, and a name is never given to a second person. `--adopt` is for
making an account whose name already owns artifacts or shares, for example when moving an install
from gateway mode to builtin mode.

If you run `bun src/admin.ts` yourself instead of the wrapper, give it the same `FOLIO_*` settings as
the server, or it opens a different data folder.

## Connecting models

TraceFolio keeps settings for AI models: which providers it may call, a key for each, and which
model each kind of work uses. What reaches a provider is listing its models, the **Test** button
(both described below), and **Send to Model** (or **Ask again**) in the comments, which asks the
person's `current` model (see [Comments](README.md#comments)).

Everyone signed in with a name (not an agent token) has the **Models** page, from the gallery's
**Models** link. Admins see two more sections there: **Providers** and **Default roles for
everyone**.

### Providers

A provider is an address, an API style and, usually, a key. There are two kinds:

- **The instance's providers.** An admin adds them, and everyone on this server can use them. The
  address can be anything, such as a model server on this machine or on your network.
- **Personal keys.** A person saves their own key for one of the cloud services TraceFolio knows:
  OpenAI, Anthropic, OpenRouter, Google, Groq, Mistral, DeepSeek and xAI. TraceFolio supplies the
  address and the API style, and a person cannot change them or add another service. Only the person
  who saved a key can see that it exists or use it; an admin cannot either. Saving a key for a
  service again replaces the old one.

An API style says how TraceFolio talks to the provider:

| Style | TraceFolio sends requests to | Example base URL |
|---|---|---|
| `openai-chat` | `<base URL>/chat/completions` | `http://127.0.0.1:8080/v1` |
| `openai-responses` | `<base URL>/responses` | `https://api.openai.com/v1` |
| `anthropic` | `<base URL>/v1/messages` | `https://api.anthropic.com` |

The base URL is the address before that part. An OpenAI-style base URL usually ends in `/v1`, and
TraceFolio adds `/chat/completions`, `/responses` or `/models` to it. An Anthropic-style base URL is
given without `/v1`: TraceFolio adds `/v1/messages` and `/v1/models` itself. It must be `http` or
`https`, with no login, query or fragment (the key has its own field), and TraceFolio drops a
trailing `/`. To add a local OpenAI-compatible server that listens on this machine:

```
folio-admin models add-provider local http://127.0.0.1:8080/v1 openai-chat
```

`127.0.0.1` is the machine TraceFolio runs on. The name (`local` here) is how you refer to the
provider later: 1 to 64 characters, lowercase letters a to z, digits, dots, underscores and hyphens,
starting with a letter or a digit, as for an account name. If the server wants a key, give it in a
file, or on standard input with `-`:

```
folio-admin models add-provider local http://127.0.0.1:8080/v1 openai-chat --key-file /path/to/key.txt
printf '%s' "$KEY" | folio-admin models add-provider cloud https://api.example.com/v1 openai-chat --key-file -
```

A key is never taken from the command line, where every process on the machine can read it. The
**Providers** section does the same with a form: name, base URL, API style, optional key, and the
models typed by hand.

Right after a provider or key is saved, TraceFolio asks the provider which models it has
(`GET <base URL>/models`, or `<base URL>/v1/models` for `anthropic`) and stores the list. If that
fails, the provider is saved anyway and the reason is shown; the list it already had stays. A provider
that lists nothing, or lists too few, can be given model ids by hand: `--model <id>` (repeat it), or
one per line in the form. A personal key takes them the same way, for a service that will not list
models for that key: in the key's form when it is saved, or later with **Edit models** on its row,
which changes the list without the key being entered again. **Refresh** asks again. Listing waits at most 15 seconds for a provider,
and a provider that answers with a redirect is treated as a failure.

All the `folio-admin models` commands:

```
folio-admin models list                       # providers and default roles
folio-admin models add-provider <name> <base-url> <api> [--key-file <path>|-] [--model <id>]...
folio-admin models remove-provider <name>
folio-admin models default-role <role> <provider>/<model>[:<level>]
folio-admin models default-role <role> --clear
```

In `add-provider`, `<api>` is `openai-chat`, `openai-responses` or `anthropic`. Removing a
provider also removes every choice that named it; those roles fall back as if they had never been
set. `folio-admin` must see the same settings as the server, as in
[People and folio-admin](#people-and-folio-admin): otherwise it opens another data folder and seals
keys under another key file.

### Roles and the fallback

A role is a kind of work. Each one can be given a provider, a model and a thinking level:

| Role | For |
|---|---|
| `default` | any role that has no choice of its own |
| `smol` | quick, small jobs |
| `think` | jobs that need more reasoning |
| `vision` | jobs with images |
| `comments` | work on comments (not used yet: Send to Model uses `current`) |
| `current` | the model picked in the picker (personal only) |

The level is `low`, `medium` or `high`, or none, which leaves it to the provider. It decides how
much the model reasons before it answers. A level is sent the way each API style takes it
(`reasoning_effort` for `openai-chat`, `reasoning.effort` for `openai-responses`, adaptive thinking
with that effort for `anthropic`), and a model that does not take it answers with the provider's
error: for that model, leave the level unset.

Each person sets their own roles on the Models page. The picker in the viewer's top bar sets
`current` to a model with no level (the **Current** row on the Models page sets one); it shows only
when there is a model to pick. An admin sets
defaults for everyone in **Default roles for everyone** or with `folio-admin models default-role`,
for example:

```
folio-admin models default-role think local/my-model:high
```

A model id may itself hold `/` and `:`; only a trailing `:low`, `:medium` or `:high` counts as the
level, and any other ending is part of the model id. A default can name only the instance's providers, never anyone's personal key. The
model need not be in the provider's list.

For a role, TraceFolio uses the first of these that is set:

1. the person's own choice for that role;
2. the admin's default for that role;
3. the person's own `default`;
4. the admin's `default`.

If none is set, whatever needed a model says that no model is set. For `current` the order is the
person's `current`, then their `default`, then the admin's `default`. Under each role the Models page
shows which of these it comes to and where it came from.

### Testing

**Test**, next to each role, sends one short fixed question ("Reply with the single word: ready")
to the model that role uses and shows the answer, or the reason it failed. A test of a model that
does not answer in 15 seconds says so, and nothing stored changes. A local model that is still
loading can take longer than that; try again once it has loaded.

### The key file

Saved keys are stored encrypted (AES-256-GCM), under a secret that is not in the database: the file
`model-secrets.key` in the data folder, made at first start like `token-secret` and `id-secret`, or
the value of `FOLIO_MODEL_SECRET`. See [Settings](#settings) and [Backups](#backups).

- **Back it up with the database.** A database restored without its `model-secrets.key` still has
  the providers, roles and models, but no readable keys.
- **If the file is lost or replaced**, TraceFolio starts anyway and a new file is made if there is
  none. Each provider with a saved key then answers that its key cannot be read and must be entered
  again; save it again on the Models page. Providers without a key, and every other part of
  TraceFolio, are not affected.
- **If the file is empty or shorter than 32 bytes**, TraceFolio will not start. The message names
  the file.
- Never copy the file into a repository or share it. Anyone who holds both it and the database can
  read every saved key.

Beside the encrypted value, TraceFolio keeps the last four characters of a key, to show which one is
saved, and only for a key of 8 or more characters. The Models page, the API, `folio-admin` and the
logs never show more than that. What a request to a provider carries, and which providers count as
remote, is in [Security](../SECURITY.md#model-keys-and-providers).

## The folio command

`folio` publishes, reads, shares, exports and answers comments from a terminal, for people and for
agents. From the clone:

```
bun src/cli/folio.ts --help
```

To type `folio` instead, run this in the clone folder to put a small script on your `PATH`:

```
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec bun "%s/src/cli/folio.ts" "$@"\n' "$PWD" > ~/.local/bin/folio
chmod +x ~/.local/bin/folio
```

It needs the server's address and an agent token. Make the token on the **Account** page (the
gallery's **Account** link, then **Agent tokens**); it is shown once. Then either export both:

```
export FOLIO_SERVER=https://folio.example.com
export FOLIO_TOKEN=folio_...
```

or put them in `~/.config/folio/cli.json`:

```
{"server": "https://folio.example.com", "token": "folio_..."}
```

`FOLIO_SERVER` and `FOLIO_TOKEN` win over the file. `FOLIO_CONFIG` names another folder for
`cli.json`. An agent acts with the rights of the person who made its token. An agent token carries
no groups, so a share to a group does not reach agents.

`folio mcp` gives an agent the same commands as tools, using the same settings; see
[Agents (MCP)](README.md#agents-mcp).

## Exports and videos

PDF, PNG and Markdown exports run the page in headless Chrome. The server starts it on the first
export and closes it after a minute with nothing to do. The start-up line `folio chrome:` shows which
browser it found, or `exports off`. Zip and single-HTML exports need no browser.

Thumbnails use the same Chrome. Every create, publish and import renders the new page there, as
nobody, to make its thumbnail, and each server start does the same for any current version that
has none yet. Without Chrome there are no thumbnails.

Video uploads use ffmpeg to take a poster frame and, when needed, to move the file's index to the
front so it plays before it has fully loaded. Nothing is re-encoded. The start-up line says
`folio video conversion: <path>` or `folio video conversion off (no ffmpeg on PATH)`.

## Backups

Everything is in the data folder:

- `folio.db`, the database;
- `blobs/`, every stored file, named by its content hash;
- `token-secret`, which signs page links;
- `id-secret`, which derives the id each person has on each page. A page's private data for each
  person is stored under that id;
- `model-secrets.key`, which seals the model API keys people and admins save. Without it those keys
  must be entered again.

Back up all of it, the secrets included. Without `id-secret`, a restored database cannot find
anyone's private page data again. Never change or rotate `id-secret`. Replacing `token-secret` only
ends the page links already handed out. If you set `FOLIO_TOKEN_SECRET`, `FOLIO_ID_SECRET` or `FOLIO_MODEL_SECRET` in the
environment instead, keep those values safe yourself.

`examples/backup.sh` makes a consistent copy while the server runs:

```
examples/backup.sh /home/<user>/.local/share/folio /path/to/backups/folio
```

It copies the database with SQLite's online backup, keeps one dated copy per day for 14 days, copies
`blobs/` without deleting anything, and copies the secret files. Run it from cron or a systemd timer as
the user that owns the data folder. Keep the backup folder as private as the data folder.

## Updating

TraceFolio looks for a new release about once a week and tells its admins. It never installs
anything by itself: an admin chooses to.

### The weekly check

At start, and then every hour, TraceFolio checks whether its last good check is a week old. If it
is, it asks `FOLIO_UPDATE_URL` for the latest release. That is one `GET` with the header
`User-Agent: TraceFolio`, no token and nothing about your install. A check that fails is tried
again a day later. Only published releases count: GitHub leaves out drafts and pre-releases. A fork,
or a Gitea or Forgejo server that answers in the same shape, can set its own `FOLIO_UPDATE_URL`.

To turn the weekly check off, clear **Check for a new release once a week** in the Updates section
of the account page, or run `folio-admin update checks off`. **Check now** still works when the
weekly check is off.

### Who sees updates

Only admins. With built-in sign-in, those are the accounts with the admin role. Behind a gateway,
nobody has a role, so name them in `FOLIO_ADMINS`, comma-separated with no spaces:

```
FOLIO_ADMINS=<name>,<other name>
```

Without `FOLIO_ADMINS`, nobody sees updates in the browser behind a gateway, and `folio-admin`
still works. Agent tokens never manage updates.

When a newer release is out, an admin's gallery shows **TraceFolio X is available**, with
**What's new** (the release page), **Update** and **Dismiss**. Dismiss hides the notice for that
version only: the next release shows it again. Each admin dismisses for themself.

The **Updates** section of the account page shows the version this install runs, the latest
release and its notes, when the last check got an answer, **Check now**, **Update to X** and the
weekly switch.

### Installing an update

Click **Update to X**, then confirm. Or, on the server:

```
folio-admin update status
folio-admin update check
folio-admin update apply <version>
folio-admin update checks on|off
```

Installing works on a git clone, set up as in [First start](#first-start). TraceFolio refuses, and
says why (usually with the commands to run by hand), unless:

- the install folder is a git clone, with no changes to tracked files (`git status`);
- the install folder, `.git` included, is owned by the user TraceFolio runs as (the `User=` of
  `folio.service`). A clone made by root, such as `/srv/folio`, is refused: git answers "detected
  dubious ownership", and TraceFolio says the folder is not a git checkout and quotes git. Give the
  folder to that user once: `sudo chown -R <user>: <folio dir>`;
- `git` is on the `PATH` of the user TraceFolio runs as;
- the clone has an `origin` remote, `origin` has the release's tag, and the tag comes after the
  commit checked out (a fast-forward). With an `ssh` origin, git must not need a passphrase: it is
  never asked for one, so the fetch fails instead.

Run `folio-admin update apply` as that same user too, for example with `sudo -u <user>`. Run as
anyone else, it leaves `<data>/backups/` and `<data>/update.lock` owned by them, and the moved
clone's files too.

It also refuses when the clone is already at the release's commit. There is nothing to do by hand
then; if TraceFolio still shows the old version, restart it.

Then it:

1. copies the database to `<data>/backups/folio-<old version>-<UTC time>.db` (readable only by the
   service user);
2. fetches the tag from `origin` (git keeps it as a local tag) and moves to it
   (`git merge --ff-only` on a branch, `git checkout --detach` when no branch is checked out);
3. runs `bun install --frozen-lockfile`. If that fails, it moves back, installs the old
   dependencies again and reports what failed; nothing restarts.
4. restarts. When systemd started it (the unit's `ExecStart` runs `bun` itself, as in
   `examples/folio.service`, not through a shell script), it exits with code 75, and the unit's
   `Restart=on-failure` starts the new version (keep that line in `folio.service`). Otherwise, and
   after `folio-admin update apply`, it says "restart TraceFolio to finish": restart it yourself,
   soon. Until then the running server sends each page's HTML as it read it at start, but the
   scripts and styles it reads from disk are already the new version's, so pages can misbehave.

Database changes are applied when the new version starts. One install runs at a time. The copy
from step 1 is the way back. To return to the old version:

1. Stop TraceFolio.
2. In the install folder: `git fetch origin tag <old tag>` (needed when git has no local copy of
   that tag, as in a clone made before it was tagged; harmless otherwise), then
   `git checkout --detach <old tag>`, then `bun install --frozen-lockfile`.
3. In the data folder, remove `folio.db-wal` and `folio.db-shm` if they are there, then put the copy
   back as `folio.db` (keep its mode 600).
4. Start TraceFolio.

The copies are not removed automatically.

### Updating by hand

For an install that is not a git clone, or to do it yourself:

1. Back up the data folder (`examples/backup.sh`).
2. Stop the server.
3. In the install folder: `git fetch origin tag <tag>`, then `git merge --ff-only <tag>`
   (`git checkout --detach <tag>` when no branch is checked out), then
   `bun install --frozen-lockfile`.
4. Start the server. Database changes are applied at start.

To go back to an older version, restore the backup made in step 1.
