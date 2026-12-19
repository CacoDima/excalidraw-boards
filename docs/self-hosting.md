# Self-hosting

One container, one port (3779), one data directory. No database.

## Docker Compose

The repository's `compose.yml` builds the image (a minute or two the first time)
and keeps boards in `./data`:

```sh
docker compose up -d
docker compose logs -f
```

To run the image yourself:

```sh
docker build -t excalidraw-boards .
docker run -d --name excalidraw-boards -p 127.0.0.1:3779:3779 \
  -e PUBLIC_URL=http://localhost:3779 \
  -v "$PWD/data:/data" excalidraw-boards
```

The image builds on amd64 and arm64. The server runs as root unless you pass a
user; to run as yourself, add `--user "$(id -u):$(id -g)"` and make sure that
user owns the data directory.

## Security

Sign-in is required for the app, the API, live updates and MCP. The first
account is the server owner. An account sees its own projects and what was
shared with it. A view link opens one board and nothing else, with no account.

By default signup stays open: anyone who can reach the port can create an
account with an email and a password. They cannot see your boards unless you
share them, but they do get an account of their own. That is fine on
`localhost` or a private network. On any other network, do one of these:

- Keep it on localhost. The Compose file publishes the port on `127.0.0.1` only;
  change it to `"3779:3779"` only on a network you trust.
- Put it on a private network such as [Tailscale](https://tailscale.com) or
  WireGuard, and do not expose it to the internet.
- Turn on OpenID Connect (below). Password signup and login then close, and
  the identity provider is the only way in. MCP still uses an account token.

## OpenID Connect

Set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and either `OIDC_CLIENT_SECRET` or
`OIDC_CLIENT_SECRET_FILE`. The issuer is the OpenID Provider URL, for Kanidm
`https://idm.example.com/oauth2/openid/<client-id>`. Register the redirect
URI `{PUBLIC_URL}/api/oidc/callback`. The server uses authorization code with
PKCE, checks the ID token against the issuer JWKS, and stores the
`preferred_username` as the account name. Share a project by that username;
the other person has to open the app once first.

A browser with no session is sent to `/api/oidc/start`. `/mcp`, `/healthz`
and public view links stay open without a browser login.

The server only answers requests addressed to `localhost`, the host of
`PUBLIC_URL`, or a name in `ALLOWED_HOSTS`, and refuses others with 403. That
stops DNS rebinding, where a web page points its own domain at your machine.
Login does not replace it. If you open the app by another name or IP (a LAN
address, a second domain), set `PUBLIC_URL` or add it to `ALLOWED_HOSTS`.

A forgotten password is reset from the shell, with the server stopped:

```sh
DATA_DIR=./data node scripts/reset-password.mjs ada@example.com 'a new password'
```

## Behind a reverse proxy

Any HTTP proxy works. Two things matter: allow large request bodies (pasted
images go into the board, up to 64 MB per save) and do not buffer
`/api/events`, which is a server-sent event stream that carries live updates.

Caddy (both are handled by default):

```
draw.example.com {
	reverse_proxy localhost:3779
}
```

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3779;
    client_max_body_size 64m;
}
location /api/events {
    proxy_pass http://127.0.0.1:3779;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

Set `PUBLIC_URL` to the address you open, so links in MCP results point at it.
Caddy passes the original `Host` header, so that name must be the host of
`PUBLIC_URL` or listed in `ALLOWED_HOSTS`; the nginx config above connects as
`127.0.0.1`, which is always allowed.

## Configuration

| Variable | Default | |
|---|---|---|
| `PORT` | `3779` | Port the server listens on |
| `DATA_DIR` | `./data` (`/data` in the image) | Accounts, projects, boards, trash, history and libraries |
| `PUBLIC_URL` | `http://localhost:$PORT` | The URL you open the app at. Used for board links in MCP results, and its host name is allowed (below) |
| `ALLOWED_HOSTS` | none | More host names the server answers to, comma-separated (`board.lan,192.168.1.5`); `*` turns the check off |
| `OIDC_ISSUER` | none | OpenID Provider URL. When set, password signup and login close |
| `OIDC_CLIENT_ID` | none | OAuth client id |
| `OIDC_CLIENT_SECRET` | none | Confidential client secret. Prefer the file form below |
| `OIDC_CLIENT_SECRET_FILE` | none | Path to a file that holds the client secret |

## Backups

The data directory is the whole state, as plain files: back it up with whatever
you use for files (`rsync`, `restic`, a nightly `tar`). A file copy taken while
the server runs is safe, because boards are written to a temporary file and then
renamed into place.

For mistakes rather than disasters, the server keeps its own safety nets:
deleted boards go to `trash/`, and earlier versions to `history/`
([details](boards.md#history)).

## Upgrading

```sh
git pull
docker compose up -d --build
```

Boards are standard Excalidraw files, so they are not tied to a version of this
app.
