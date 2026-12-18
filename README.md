# hardchats — irc, held open while you're away

a web irc client with no sockets in it. the daemon (bownser, on the
cloudzy box) holds the only irc connection as oz; this repo is the
window you look through: a static ui plus serverless api routes at
`/api/bouncer/*`, backed by upstash kv. browser never touches irc,
no function holds a tcp socket, everything crosses kv over https.
the daemon posts channel traffic in, polls your sends out, acks what
it actually said. like a very patient answering machine that can
also do ansi art.

extracted dec 13, 2026 from `casuconsulto.click/hardchats/` (it lived
in a subdirectory for security-by-obscurity reasons; oz retired the
obscurity) to its own subdomain so it gets the full treatment:
prod/dev switch, preview sub, the works.

```
browser --https--> hardchats.casuconsulto.click (static ui)
                   + /api/bouncer/* (serverless, same origin)
daemon  --https--> POST /api/bouncer/ingest   (channel traffic -> kv)
daemon  --https--> GET  /api/bouncer/outbox   (your sends <- kv)
daemon  --https--> POST /api/bouncer/ack      (confirm sent)
```

## layout

```
index.html        static ui + theme boot snippet + og meta
app.js            login, channels, polling log, composer, uploads
appearance.js     shared theme selector mount + legacy shim
style.css         base phosphor + theme reskins
themes.css        vendored central theme colors (ozmos343/themes,
                  adapters/hardchats.json; regenerate, don't hand-edit)
fonts.css         generated @font-face + per-font stacks
fonts/            self-hosted woff2 (gohu + nerd fonts + symbols, 35mb;
                  stays vercel static in both switch modes)
hub-bg.*          hub theme living background
assets/shared/js/ glyph field + living background (hub theme)
sw.js             web push service worker (scope /)
manifest.webmanifest  pwa manifest
og-image.png      1200x630, phosphor, scanlines, obviously
middleware.js     prod/dev switch front (see below)
api/bouncer/      router.js is the single function; every
                  /api/bouncer/* url rewrites here with ?route=<name>;
                  _*.js are handler modules, _-prefixed so vercel
                  does not make functions out of them
tests/            jsdom ui suites + router consolidation checks
```

## prod / dev switch

middleware pattern (contract: deploy-budget `docs/toggle.md`).
middleware asks the budget service for the mode per request:

- **prod**: pass through — static ui + api serve from this vercel
  project.
- **dev** (internal identifier `preview`): page/asset requests detour
  to the ssr router, which fetches
  `hardchats.preview.casuconsulto.click`, injects the
  "(under development)" badge, strips noindex.
- `/api/*` never detours: the api is identical in both modes, so the
  dev ui talks to the live daemon and kv. `/fonts/*` stays vercel
  static in both modes; font changes do not toggle.
- visitor override: `?env=dev|development|preview|prod|clear`,
  cookie `casu-env-hardchats`, precedence query > cookie > switch.
  fail-open to prod on any error.
- new projects default to dev; flip with
  `driver/switch.py flip hardchats prod --reason "..."`.

## deploys

through the deployment driver only, manifests in deploy-budget
registry (`hardchats` slug). a deploy counts only when its token is
observed live on the surface.

```sh
cd ~/workspace/deploy-budget
python3 driver/deploy.py hardchats --channel preview --what ... --why-prod ... --verified ...
python3 driver/deploy.py hardchats --channel prod    --what ... --why-prod ... --verified ...
```

preview = generic preview host (static dist on the cloudzy box,
api routes honestly absent there — canonical dev mode supplies the
api). prod = this vercel project.

## env (vercel project `hardchats`, production)

| var | what it is |
| --- | --- |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | kv rest endpoint + token (upstash; `UPSTASH_REDIS_REST_*` also accepted) |
| `BOUNCER_API_TOKEN` | daemon bearer — must equal the daemon's `.env` token on the box; a mismatch 401s ingest/outbox |
| `BOUNCER_MCP_TOKEN` | casu-mcp bearer (messages/send/status via mcp.casuconsulto.click/bouncer); twin lives in casu-mcp's env on ec2 |
| `BOUNCER_UI_PASSCODE_HASH` | sha256 hex of the ui passcode |
| `BOUNCER_UI_SECRET` | hmac secret signing session cookies (falls back to passcode hash) |
| `UPLOAD_TOKEN_SECRET` | shared secret with the up-service, signs upload tokens; twin in up's env on the box |
| `ARCHIVE_API_BASE` / `ARCHIVE_API_TOKEN` | archive query service on the box (scrollback/search); token twin is `ARCHIVE_TOKEN` in archive.env |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | web push. subscriptions are per-origin, so the subdomain move means browsers re-subscribe |

secrets are never in git. sensitive-type vercel vars cannot be read
back; twins live with their counterparties (box/ec2 env files).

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
