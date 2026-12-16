#!/usr/bin/env bash
# Deploy the hardchats relay (bouncer api + /harness route) to the
# EC2 api host. Run from the VM. Modeled on tasks-api/deploy.sh.
#
# Topology (dec 16 2026): api.casuconsulto.click is the EC2 box;
# 343-harness runs on the cloud box, loopback 127.0.0.1:8085. So:
#   deck -> api.casuconsulto.click/harness/*   (ec2 caddy)
#        -> hardchats-relay 127.0.0.1:8027     (auth, caps, headers)
#        -> https://cloud.casuconsulto.click/harness/*
#        -> cloud caddy handle_path /harness* -> 127.0.0.1:8085
# The cloud leg is locked to the api host's source ip and answers
# 404 to everyone else; the api route is the only door. Harness
# bind and auth are unchanged (it has none; the relay is the lock).
#
# Steps: dedicated deck token (generated here, stored mode 600 in
# ~/.config/hardchats/ on the VM, never printed) -> cloud caddy leg
# (backup, insert, validate, reload, verify 404 from here + 200
# from ec2) -> rsync relay/server.js + relay/harness.js -> relay.env
# harness keys appended on the box (existing keys untouched) ->
# systemd restart hardchats-relay -> ec2 caddy handle /harness*
# (backup, insert, validate, reload) -> smoke: unauthed 401, authed
# health + models. A real completion is NOT part of deploy smoke;
# it spends provider quota and is run deliberately.
#
# Rollback: remove the handle /harness* block from the ec2
# Caddyfile (backup alongside it), caddy validate + reload — the
# door closes; the cloud leg and relay handler are inert without
# it. Full rollback also removes handle_path /harness* on cloud.
# Does NOT touch kv.json, the bouncer handlers, or other vhosts.
set -euo pipefail

BOX=ubuntu@54.204.96.124
KEY=/home/hatch/.ssh/bouncer-aws.pem
CLOUD=tacitus@cloud.casuconsulto.click
CLOUD_KEY=/home/hatch/.ssh/id_ed25519
REMOTE=/home/ubuntu/hardchats-relay
HERE="$(cd "$(dirname "$0")" && pwd)"
API_HOST_IP=54.204.96.124

echo "== dedicated deck token (mode 600 on the vm only) =="
mkdir -p "$HOME/.config/hardchats"
chmod 700 "$HOME/.config/hardchats"
TOKEN_FILE="$HOME/.config/hardchats/harness-deck-token"
if [ -f "$TOKEN_FILE" ]; then echo "deck token already exists, reusing"; else
  python3 -c "import secrets; print(secrets.token_urlsafe(32))" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  echo "deck token generated"
fi

echo "== cloud caddy leg: handle_path /harness* (api-host ip only) =="
ssh -i "$CLOUD_KEY" "$CLOUD" "API_HOST_IP=$API_HOST_IP bash -s" <<'REMOTE_EOF'
set -euo pipefail
sudo API_HOST_IP="$API_HOST_IP" python3 - <<'PYEOF'
import os, shutil, time
path = "/etc/caddy/Caddyfile"
text = open(path).read()
if "handle_path /harness*" in text:
    print("cloud caddyfile already has /harness leg")
else:
    block = (
        "\t# casu-deck prompt -> 343-harness (dec 16 2026): the api\n"
        "\t# host relay is the only caller (auth + caps live there);\n"
        "\t# everyone else gets 404. handle_path strips /harness.\n"
        "\thandle_path /harness* {\n"
        "\t\t@apihost remote_ip %s\n"
        "\t\thandle @apihost {\n"
        "\t\t\treverse_proxy 127.0.0.1:8085\n"
        "\t\t}\n"
        "\t\trespond 404\n"
        "\t}\n\n" % os.environ["API_HOST_IP"]
    )
    assert "cloud.casuconsulto.click {\n" in text
    shutil.copy(path, path + ".bak-harness-" + time.strftime("%Y%m%d%H%M%S"))
    text = text.replace("cloud.casuconsulto.click {\n",
                        "cloud.casuconsulto.click {\n" + block, 1)
    open(path, "w").write(text)
    print("cloud caddyfile updated (backup written)")
PYEOF
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
echo "cloud caddy validated + reloaded"
REMOTE_EOF
code=$(curl -s -o /dev/null -w "%{http_code}" https://cloud.casuconsulto.click/harness/health)
echo "cloud leg from vm (not api host): $code (want 404)"
[ "$code" = "404" ]
ssh -i "$KEY" "$BOX" 'curl -s -m 10 https://cloud.casuconsulto.click/harness/health' | cut -c1-200
echo "cloud leg from api host: health above (want harness json)"

echo "== rsync relay code =="
rsync -az -e "ssh -i $KEY -o StrictHostKeyChecking=accept-new" \
  "$HERE"/server.js "$HERE"/harness.js "$BOX:$REMOTE/relay/"

echo "== relay.env harness keys (appended on the box, nothing printed) =="
ssh -i "$KEY" "$BOX" "mkdir -p $REMOTE/.tokens-pending"
scp -i "$KEY" -o StrictHostKeyChecking=accept-new "$TOKEN_FILE" "$BOX:$REMOTE/.tokens-pending/deck-token"
ssh -i "$KEY" "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
cd /home/ubuntu/hardchats-relay
python3 - <<'PYEOF'
import os
env_path = "/home/ubuntu/hardchats-relay/relay.env"
lines = open(env_path).read().splitlines()
keys = {l.split("=", 1)[0] for l in lines if "=" in l and not l.startswith("#")}
token = open("/home/ubuntu/hardchats-relay/.tokens-pending/deck-token").read().strip()
assert token, "empty deck token"
want = [
    ("HARNESS_UPSTREAM_URL", "https://cloud.casuconsulto.click/harness"),
    ("HARNESS_USER", "oz"),
    ("HARNESS_DECK_TOKEN", token),
    ("HARNESS_MAX_BODY_BYTES", "262144"),
    ("HARNESS_MAX_TOKENS_CAP", "4096"),
    ("HARNESS_RATE_PER_MIN", "6"),
    ("HARNESS_DAILY_CAP", "200"),
    ("HARNESS_TIMEOUT_MS", "180000"),
]
added = []
for k, v in want:
    if k not in keys:
        lines.append("%s=%s" % (k, v))
        added.append(k)
open(env_path, "w").write("\n".join(lines) + "\n")
os.chmod(env_path, 0o600)
p = "/home/ubuntu/hardchats-relay/.tokens-pending/deck-token"
open(p, "w").write("x" * 64)
os.unlink(p)
os.rmdir("/home/ubuntu/hardchats-relay/.tokens-pending")
print("relay.env keys added:", ",".join(added) or "none (already present)")
PYEOF
REMOTE_EOF

echo "== systemd restart hardchats-relay =="
ssh -i "$KEY" "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
sudo systemctl restart hardchats-relay
sleep 2
sudo systemctl is-active hardchats-relay
curl -s -o /dev/null -w "relay local unauthed /harness/health: %{http_code}\n" \
  http://127.0.0.1:8027/harness/health
curl -s -o /dev/null -w "relay local unauthed bouncer status: %{http_code}\n" \
  http://127.0.0.1:8027/api/bouncer/status
REMOTE_EOF

echo "== ec2 caddy: handle /harness* on api.casuconsulto.click =="
ssh -i "$KEY" "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
sudo python3 - <<'PYEOF'
import shutil, time
path = "/etc/caddy/Caddyfile"
text = open(path).read()
if "handle /harness*" in text:
    print("ec2 caddyfile already has /harness")
else:
    block = (
        "\t# casu-deck prompt -> 343-harness (dec 16 2026): relay\n"
        "\t# does auth/caps/caller headers, then proxies to the\n"
        "\t# cloud box harness leg. no prefix strip here.\n"
        "\thandle /harness* {\n"
        "\t\treverse_proxy 127.0.0.1:8027\n"
        "\t}\n\n"
    )
    assert "api.casuconsulto.click {\n" in text
    shutil.copy(path, path + ".bak-harness-" + time.strftime("%Y%m%d%H%M%S"))
    text = text.replace("api.casuconsulto.click {\n",
                        "api.casuconsulto.click {\n" + block, 1)
    open(path, "w").write(text)
    print("ec2 caddyfile updated (backup written)")
PYEOF
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
echo "ec2 caddy validated + reloaded"
REMOTE_EOF

echo "== smoke =="
curl -s -o /dev/null -w "unauthed health: %{http_code} (want 401)\n" \
  https://api.casuconsulto.click/harness/health
curl -s -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  https://api.casuconsulto.click/harness/health | cut -c1-300
curl -s -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  https://api.casuconsulto.click/harness/v1/models | cut -c1-300
curl -s -o /dev/null -w "bouncer status unauthed: %{http_code} (want 401, regression check)\n" \
  https://api.casuconsulto.click/api/bouncer/status
echo "deploy done: https://api.casuconsulto.click/harness/health"
