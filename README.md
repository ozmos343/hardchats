# hardchats — irc, held open while you're away

a web irc client with no sockets in it. the daemon (bownser, on
the ec2 api host) holds the only irc connection as oz; this repo
is the window you look through: a static ui plus the bouncer api
routes at `/api/bouncer/*`, served by the box relay
(`relay/server.js`) over a direct sqlite store
(`api/bouncer/_store.js`). browser never touches irc. the ui's
default transport is websocket pubsub against the bownser api;
the bouncer api is auth/push/upload-token plus the
`?transport=kv` rollback path. the daemon posts channel traffic
in, long-polls your sends out (`GET /outbox?wait=25`, woken by
the store on send — no poll ramp since dec 18 2026), acks what
it actually said. like a very patient answering machine that
can also do ansi art.

extracted dec 13, 2026 from `casuconsulto.click/hardchats/` (it
lived in a subdirectory for security-by-obscurity reasons; oz
retired the obscurity) to its own subdomain. canonical left
vercel dec 18, 2026; `vercel.json` + `middleware.js` deleted
the same day (sweep item 8).

```
browser --https--> hardchats.casuconsulto.click (static ui, cloudzy caddy)
                   + wss api.casuconsulto.click/bownser/ws (default transport)
                   + /api/bouncer/* (relay on ec2, sqlite store)
daemon  --https--> POST /api/bouncer/ingest   (channel traffic -> store)
daemon  --https--> GET  /api/bouncer/outbox?wait=25 (your sends, long-poll)
daemon  --https--> POST /api/bouncer/ack      (confirm sent)
```

## layout

```
index.html        static ui + theme boot snippet + og meta
app.js            login, channels, ws/kv transports, composer, uploads
appearance.js     shared theme selector mount + legacy shim
style.css         base phosphor + theme reskins
themes.css        vendored central theme colors (ozmos343/themes,
                  adapters/hardchats.json; regenerate, don't hand-edit)
fonts.css         generated @font-face + per-font stacks
fonts/            self-hosted woff2 (gohu + nerd fonts + symbols, 35mb)
hub-bg.*          hub theme living background
assets/shared/js/ glyph field + living background (hub theme)
sw.js             web push service worker (scope /)
manifest.webmanifest  pwa manifest
og-image.png      1200x630, phosphor, scanlines, obviously
api/bouncer/      router.js dispatches every /api/bouncer/* url
                  (relay/server.js ROUTES is the route table);
                  _*.js are handler modules, _store.js the
                  direct sqlite store
relay/            box relay: api dispatch + static fallback +
                  /harness route. deploy.sh is the legacy
                  harness-topology script, not the deploy path
tests/            jsdom ui suites + router/store checks
```

## deploys

through the deployment driver only, manifests in deploy-budget
registry. a deploy counts only when its token is observed live
on the surface.

```sh
cd ~/workspace/deploy-budget
# static ui -> cloudzy /srv/hardchats-prod/www (canonical)
python3 driver/deploy.py hardchats --channel service --force-target --what ... --why-prod ... --verified ...
# bouncer api + relay -> ec2 hardchats-relay (restarts the relay)
python3 driver/deploy.py hardchats-relay --channel service --what ... --why-prod ... --verified ...
# preview ui -> hardchats.preview.casuconsulto.click
python3 driver/deploy.py hardchats --channel preview --what ... --why-prod ... --verified ...
```

`--force-target` on the statics service deploy: the budget
switch still reads preview (middleware-toggle legacy) while
canonical caddy serves the www unconditionally; until the
switch is reconciled the driver needs the explicit override.
the registry `prod` channel is the retired vercel path — do
not use it.

## env (relay.env on the ec2 api host, mode 600)

| var | what it is |
| --- | --- |
| `HARDCHATS_DB_FILE` | sqlite store file (live storage; first open imports the legacy json below) |
| `HARDCHATS_KV_FILE` | legacy kv.json — imported once into an empty db, left on disk as pre-migration backup; rollback export target |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | retired loopback shim vars; ignored while `HARDCHATS_DB_FILE` is set, kept only for rollback to the previous relay |
| `BOUNCER_API_TOKEN` | daemon bearer — must equal the daemon's `.env` token; a mismatch 401s ingest/outbox |
| `BOUNCER_MCP_TOKEN` | casu-mcp bearer (messages/send/status via mcp.casuconsulto.click/bouncer); twin lives in casu-mcp's env on ec2 |
| `BOUNCER_UI_PASSCODE_HASH` | sha256 hex of the ui passcode |
| `BOUNCER_UI_SECRET` | hmac secret signing session cookies (falls back to passcode hash) |
| `UPLOAD_TOKEN_SECRET` | shared secret with the up-service, signs upload tokens; twin in up's env on the box |
| `ARCHIVE_API_BASE` / `ARCHIVE_API_TOKEN` | archive query service on the box (scrollback/search); token twin is `ARCHIVE_TOKEN` in archive.env |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | web push. subscriptions are per-origin, so the subdomain move means browsers re-subscribe |

secrets are never in git. rollback for the store migration:
`node api/bouncer/_store.js export <db> <kv.json>` on the box,
unset `HARDCHATS_DB_FILE`, redeploy the previous relay commit
via the driver — the old shim reads the exported json.

## passkey login

webauthn alongside the passcode (passcode stays fallback, unchanged).
one design for irc (dec 18, 2026 audit): ceremony + credential
registry live in bownser only — `api.casuconsulto.click/bownser/
auth/passkey/*`, rp_id `hardchats.casuconsulto.click` (narrowest
binding; preview host cannot run ceremonies, passcode there),
registry `passkeys.json` beside bownser's `users.json`. enroll from
a logged-in session (settings → enroll passkey, gated by a session
bearer from `/bownser-token`); the login view offers passkey only
when a credential exists server-side. after a login assertion,
bownser mints the same session-token family this api signs and
`POST /api/bouncer/passkey/session` adopts it as the ui cookie
(`api/bouncer/_passkey-session.js` — no verifier, no registry here).

retired dec 18: the dec 17 kv-backed verifier in this repo
(`_passkey.js`, rp `casuconsulto.click`, kv
`bouncer:passkey:credentials`) — a credential for one rp cannot
answer the other, and two registries would strand enrollments.
it was preview-deployed only, never prod, nobody enrolled; the kv
keys, if any ever landed, are inert with the routes gone.
credential scope is hardchats login only — not grant signing
(approve.casuconsulto.click keeps its own rp/keys).

## tests

```sh
npm test   # router checks + jsdom ui suites
```

jsdom resolves from this repo's node_modules, `~/workspace/jsdom-test`,
or the themes repo, whichever is installed. zero runtime
dependencies; node >= 18.

## notes

- image describing on upload is opt-in, off by default
  (`describeImages.v2` localstorage key; v2 reset the old opt-ins).
- themes: shared casuconsulto.click selector
  (`themes.casuconsulto.click/v1/selector.js`), phosphor default,
  font follows theme, palette is the color scheme inside the theme.
  contract: `CONTRACT.md` in ozmos343/themes.
- the old home, `casuconsulto.click/hardchats/`, redirects here.
  the hub copy is a husk; this repo is canonical for the ui + api.
  the daemon repo (bownser) keeps `web/` mirrors for reference —
  check drift before trusting them.
