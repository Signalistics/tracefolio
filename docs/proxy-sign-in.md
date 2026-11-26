# Signing in through a proxy

TraceFolio can leave sign-in to a login proxy you already run, such as Authelia, Authentik or
oauth2-proxy behind a forward-auth check. This is gateway mode. In it, TraceFolio keeps no passwords:
it believes the proxy about who is asking, but only on requests that carry a shared secret.

Read [the install guide](install.md) first; this page adds to its section on proxies.

## Settings

```
FOLIO_AUTH=gateway
FOLIO_GATEWAY_KEY=<a long random string>
FOLIO_PUBLIC_APP_ORIGIN=https://folio.example.com
FOLIO_PUBLIC_CONTENT_ORIGIN=https://content.example.com
```

Make the key with, for example, `openssl rand -hex 32`. Keep it in TraceFolio's settings file, made
readable only by root and the service user's group as [the install guide](install.md#running-as-a-service)
shows, and in a file only the proxy can read, never in the proxy's main configuration. TraceFolio
listens on 127.0.0.1, so any local user who reads the key can send requests with any `Remote-User`.

In gateway mode there is no setup link, no sign-in page and no People page. Whoever the proxy signs
in can use TraceFolio. The account page still makes and revokes each person's own agent tokens.

## What the proxy sends to the app

On every request to the app, after its login check, the proxy must send:

| Header | Required | Value |
|---|---|---|
| `Folio-Gateway-Key` | yes | the key. The proxy sets it itself, replacing any value the browser sent. |
| `Remote-User` | yes | the person's user name: lowercase letters, digits, `_`, `.` and `-`, starting with a letter or digit, at most 64 characters. A name that does not fit is refused. |
| `Remote-Name` | no | the name to show for them. |
| `Remote-Email` | no | their email address. |
| `Remote-Groups` | no | their groups, separated by commas. Group names must be lowercase too; others are ignored. |

These headers must come only from the proxy. If the browser could send its own `Remote-User` and
reach TraceFolio with the key added, it could claim to be anyone. Set them from the login check's
answer and remove any the browser sent. Check how your proxy does this before you rely on it.

A request with a wrong key is refused, whatever else it carries.

## What the proxy sends to the content site

Nothing extra. The content site needs no login: every page address carries its own signed token. It
must never see the key or the identity headers, so remove `Folio-Gateway-Key`, `Remote-User`,
`Remote-Name`, `Remote-Email`, `Remote-Groups` and `Cookie` on the way in.

## Agents

An agent (the `folio` command, a script) signs its requests with a token in an `Authorization: Bearer`
header. Such a request must reach TraceFolio *without* the key: a request with the key is taken as
the proxy's, and with no `Remote-User` it is refused. Two ways to arrange that:

- run the agent on the server itself, with `FOLIO_SERVER=http://127.0.0.1:8796`; or
- have the proxy pass requests that carry `Authorization: Bearer` straight to the app, with no login
  check and with `Folio-Gateway-Key` and the `Remote-*` headers removed.

Make tokens on the account page, or on the server with `folio-admin token create <name> --for <user>`.
An agent acts with the rights of the person it was made for. It carries no groups: a share to a group
does not reach agents.

## An example with Caddy

The end of `examples/caddy.example` has a commented gateway-mode version of both sites, using
Caddy's `forward_auth`. Adapt the login check to your proxy's own instructions for Caddy, and add a
route for agents if they connect through the proxy.

## Moving between modes

The user name is the identity everywhere: it owns artifacts, shares and saved page data. If you move
from gateway mode to builtin mode, make each account with the name the proxy used to send, using
`folio-admin user add <name> --adopt`, so they keep what they had.
