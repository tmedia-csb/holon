#!/usr/bin/env bash
# Admin helpers for a running Holon site. They use the site's bootstrap secret (FACET_BOOTSTRAP_SECRET).
#
#   scripts/admin.sh status <site>
#       How the site is set up, and whether anyone has joined.
#
#   scripts/admin.sh link <site> [email]
#       A one-time sign-in link (72 hours). With an email, only that address can use it.
#
#   scripts/admin.sh agent-token <site> <name> <file> [agent]
#       Makes an API token that acts as an agent (Claude, unless [agent] names another) and saves it to
#       <file> (readable only by you).
#
#   scripts/admin.sh google <site> <client-id>
#       Switches Google sign-in on by giving the site its Google client ID. Pass "" to switch it off.
#
# <site> is the site's address, such as https://holon.yourcompany.com or http://localhost:8910.
# The secret is read from FACET_BOOTSTRAP_SECRET, or else from the file .secrets/bootstrap-secret.
# For a local copy started as the README shows, the secret is local-only-not-a-secret.
set -euo pipefail
cd "$(dirname "$0")/.."

CMD="${1:-}"; GIVEN="${2:-}"
[ -n "$CMD" ] && [ -n "$GIVEN" ] || { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
SITE="${GIVEN%/}"
[[ "$SITE" =~ ^https?:// ]] || { echo "Give the site's full address, starting with https:// (or http://localhost:8910)." >&2; exit 1; }
if [ -n "${FACET_BOOTSTRAP_SECRET:-}" ]; then
  SECRET="$FACET_BOOTSTRAP_SECRET"
elif [ -f .secrets/bootstrap-secret ]; then
  SECRET="$(cat .secrets/bootstrap-secret)"
else
  echo "Set FACET_BOOTSTRAP_SECRET, or put the secret in .secrets/bootstrap-secret." >&2; exit 1
fi
SITE_STARTER=""
API="$SITE/api/v1"

post() { curl -sS -m 40 -X POST "$API$1" -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" -d "$2"; }
get() { curl -sS -m 40 "$API$1" -H "Authorization: Bearer $SECRET"; }

# The Python below reads the site's answer. It is quoted with single quotes, so it uses only double quotes.
READ='
import json, os, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit("The site did not answer with JSON. Is it up, and is the address right?")
if isinstance(d, dict) and "error" in d:
    sys.exit(d["error"]["message"])
'

case "$CMD" in
  status)
    get /setup | SITE="$SITE" EXPECT="$SITE_STARTER" python3 -c "$READ"'
w = d.get("workspace")
starter = "on" if d["starter_content"] else "off"
print(d["app_name"] + " at " + os.environ["SITE"])
print("Environment: " + d["environment"])
print("Google sign-in: " + ("on" if d.get("google_client_id") else "off"))
print("Example content at a first sign-in: " + starter)
if w is None:
    print("Workspace: not created yet. Nobody has signed in.")
else:
    n = w["people"]
    people = "nobody has signed in" if n == 0 else ("1 person" if n == 1 else str(n) + " people")
    print("Workspace: " + w["name"] + ". Open to " + (", ".join(w["allowed_domains"]) or "nobody new") + ".")
    print("People: " + people + ", " + ("with an owner" if w["has_owner"] else "no owner yet") + ". Agents: " + str(w["agents"]) + ".")
expect = os.environ.get("EXPECT", "")
if expect and starter != expect:
    sys.exit("WRONG: example content should be " + expect + " on this site and it is " + starter + ". Fix FACET_STARTER_CONTENT on the site, and redeploy, before anyone signs in.")
'
    ;;
  link)
    BODY="$(EMAIL="${3:-}" python3 -c 'import json, os; e = os.environ["EMAIL"]; print(json.dumps({"email": e} if e else {}))')"
    post /auth/links "$BODY" | SITE="$SITE" python3 -c "$READ"'
print(os.environ["SITE"] + d["path"])
print("Works once. Expires " + d["expires_at"], file=sys.stderr)
'
    ;;
  agent-token)
    NAME="${3:?Give the token a name}"; OUT="${4:?Give a file to save the token in}"
    OUT="${OUT/#\~/$HOME}"
    [ ! -e "$OUT" ] || { echo "$OUT is already there. Give another file, or move that one away first." >&2; exit 1; }
    mkdir -p "$(dirname "$OUT")"
    AGENT="${5:-claude}"
    BODY="$(NAME="$NAME" AGENT="$AGENT" python3 -c 'import json, os; print(json.dumps({"name": os.environ["NAME"], "as": os.environ["AGENT"]}))')"
    post /tokens "$BODY" | OUT="$OUT" python3 -c "$READ"'
path = os.environ["OUT"]
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f:
    f.write(d["token"] + "\n")
print("Saved a token for the agent to " + path + " (" + d["api_token"]["prefix"] + "…)")
'
    ;;
  google)
    BODY="$(CLIENT_ID="${3-}" python3 -c 'import json, os; print(json.dumps({"google_client_id": os.environ["CLIENT_ID"]}))')"
    post /setup "$BODY" | python3 -c "$READ"'
print("Google sign-in is " + ("on." if d.get("google_client_id") else "off."))
'
    ;;
  *)
    echo "Unknown command: $CMD" >&2; exit 1 ;;
esac
