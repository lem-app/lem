# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Sourced by every deploy/bin/ script: loads and checks lem.env and builds
# the one compose command line the instance uses. Everything done to
# containers goes through lem_compose, so the bundle test runs these same
# scripts against its own projects by setting LEM_ENV, LEM_BUNDLE, LEM_GATE,
# LEM_ETC, LEM_STATE_DIR, LEM_ADMIN_DIR, LEM_PROJECT and
# LEM_COMPOSE_OVERRIDES.

LEM_BUNDLE="${LEM_BUNDLE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
LEM_ENV="${LEM_ENV:-/etc/lem/lem.env}"
LEM_GATE="${LEM_GATE:-/etc/lem/enabled}"
LEM_ETC="${LEM_ETC:-/etc/lem}"
LEM_STATE_DIR="${LEM_STATE_DIR:-/var/lib/lem/selfcheck}"
LEM_PINS="$LEM_BUNDLE/deploy/pins.env"
# The builds of main (publish-main.yml): what staging and lem-promote run.
LEM_DEV_IMAGE=ghcr.io/lem-app/lem-control
# The highest release lem-offer-release ever offered: it offers none below.
LEM_OFFER_HIGHEST="${LEM_OFFER_STATE:-/var/lib/lem/offer}/highest"
# lem_offer_seed: before its first run, the release lem.env offers.
lem_offer_seed() {
  [ -n "$LEM_ENGINE_RELEASE" ] && [ ! -e "$LEM_OFFER_HIGHEST" ] || return 0
  install -d -m 0700 "$(dirname "$LEM_OFFER_HIGHEST")"
  echo "$LEM_ENGINE_RELEASE" >"$LEM_OFFER_HIGHEST"
}

lem_say() {
  echo "lem: $*" >&2
  if [ -z "${LEM_NO_SYSLOG:-}" ] && command -v logger >/dev/null 2>&1; then
    logger -t lem -- "$*" 2>/dev/null || true
  fi
}
lem_die() {
  lem_say "$*"
  exit 1
}

# lem_env_format: no $, backquote or backslash, so that bash and compose
# read the file alike and sourcing it runs nothing.
lem_env_format() {
  local n=0 line
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ ! "$line" =~ ^[A-Z][A-Z0-9_]*=(\"[^\"\$\`\\]*\"|[^\"\$\`\\[:space:]]*)$ ]]; then
      echo "lem: $1:$n: not KEY=value or KEY=\"value\" (no \$, backquote, backslash): $line" >&2
      return 1
    fi
  done <"$1"
}

LEM_RE_HOST='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
LEM_RE_EMAIL='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
LEM_RE_URL='^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$'
LEM_RE_IMAGE='^(sha256:[0-9a-f]{64}|[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64})$'
LEM_RE_ID='^[A-Za-z0-9._-]{1,200}$'
LEM_RE_ZONE='^Z[A-Z0-9]{4,40}$'
LEM_RE_INT='^[0-9]{1,6}$'
LEM_RE_IPV4='^((25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$'
LEM_RE_RANGES='^([0-9A-Fa-f.:]+-[0-9A-Fa-f.:]+( |$))*$'

lem_need() { # NAME REGEX [what]
  local v="${!1:-}"
  [[ "$v" =~ $2 ]] || lem_die "$LEM_ENV: $1 must be ${3:-set} (it is \"$v\")"
}

lem_load() {
  [ -f "$LEM_ENV" ] || lem_die "$LEM_ENV is missing: copy deploy/lem.env.example there and fill it in"
  if [ -z "${LEM_TEST:-}" ]; then
    # It is sourced by root.
    [ "$(stat -c %u "$LEM_ENV")" = 0 ] || lem_die "$LEM_ENV must be owned by root"
    case "$(stat -c %a "$LEM_ENV")" in
      600 | 400 | 640 | 644) ;;
      *) lem_die "$LEM_ENV must be mode 0600" ;;
    esac
  fi
  lem_env_format "$LEM_ENV" || exit 1
  # Whether this is staging is lem.env's to say, never the caller's
  # environment's.
  unset LEM_STAGING LEM_STAGING_URL
  set -a
  # shellcheck disable=SC1090 # checked above: assignments only
  . "$LEM_ENV"
  set +a
  case "${LEM_ROLE:-}" in
    cp | turn) ;;
    *) lem_die "$LEM_ENV: LEM_ROLE must be cp or turn" ;;
  esac
  lem_need LEM_APP_HOST "$LEM_RE_HOST" "a host name"
  lem_need LEM_ORIGIN_SUFFIX "$LEM_RE_HOST" "a host name"
  lem_need LEM_TURN_HOST "$LEM_RE_HOST" "a host name"
  lem_need LEM_ACME_EMAIL "$LEM_RE_EMAIL" "an email address"
  lem_need LEM_ACME_SERVER "$LEM_RE_URL" "an https URL"
  lem_need LEM_CERT_WARN_DAYS "$LEM_RE_INT" "a number of days"
  lem_need LEM_DISK_WARN_PCT "$LEM_RE_INT" "a percentage"
  [ -n "${LEM_MAINTENANCE_CALENDAR:-}" ] || lem_die "$LEM_ENV: LEM_MAINTENANCE_CALENDAR must be set"
  case "$LEM_APP_HOST" in
    *".$LEM_ORIGIN_SUFFIX") lem_die "$LEM_ENV: LEM_APP_HOST must not be under LEM_ORIGIN_SUFFIX (it would be a label host)" ;;
  esac
  LEM_TURN_ALLOWANCE="${LEM_TURN_ALLOWANCE:-}"
  [[ "$LEM_TURN_ALLOWANCE" =~ ^([1-9][0-9]{0,8}(MB|GB))?$ ]] ||
    lem_die "$LEM_ENV: LEM_TURN_ALLOWANCE must be empty or a whole number of MB or GB (20GB)"
  export LEM_TURN_ALLOWANCE
  LEM_TURN_SHARED_ALLOWANCE="${LEM_TURN_SHARED_ALLOWANCE:-}"
  [[ "$LEM_TURN_SHARED_ALLOWANCE" =~ ^([1-9][0-9]{0,8}(MB|GB))?$ ]] ||
    lem_die "$LEM_ENV: LEM_TURN_SHARED_ALLOWANCE must be empty or a whole number of MB or GB (20GB)"
  [ -z "$LEM_TURN_SHARED_ALLOWANCE" ] || [ -n "$LEM_TURN_ALLOWANCE" ] ||
    lem_die "$LEM_ENV: LEM_TURN_SHARED_ALLOWANCE needs LEM_TURN_ALLOWANCE: without it nothing is metered"
  export LEM_TURN_SHARED_ALLOWANCE
  if [ "$LEM_ROLE" = cp ]; then
    if [ -n "$LEM_TURN_ALLOWANCE" ]; then
      lem_need LEM_TURN_REPORT_FROM "$LEM_RE_IPV4" "the TURN instance's static IPv4 address (the relay meter's reports)"
    fi
    if [ -z "${LEM_ALLOW_NO_IMAGE:-}" ] || [ -n "${LEM_CONTROL_IMAGE:-}" ]; then
      lem_need LEM_CONTROL_IMAGE "$LEM_RE_IMAGE" "an image pinned by digest (repo@sha256:... or sha256:<id>)"
    fi
    case "${LEM_SIGNUP:-}" in
      allowlist | open) ;;
      *) lem_die "$LEM_ENV: LEM_SIGNUP must be allowlist or open (no default)" ;;
    esac
    [ -n "${LEM_PROVIDERS:-}" ] || lem_die "$LEM_ENV: LEM_PROVIDERS must name at least one provider"
    local p
    for p in $LEM_PROVIDERS; do
      case "$p" in
        google) lem_need LEM_GOOGLE_CLIENT_ID "$LEM_RE_ID" "Google's OAuth client id" ;;
        github) lem_need LEM_GITHUB_CLIENT_ID "$LEM_RE_ID" "the GitHub App's client id" ;;
        oidc)
          lem_need LEM_OIDC_SLUG '^[a-z][a-z0-9-]{0,31}$' "a provider slug"
          lem_need LEM_OIDC_ISSUER "$LEM_RE_URL" "the issuer's https URL"
          lem_need LEM_OIDC_CLIENT_ID "$LEM_RE_ID" "the OIDC client id"
          lem_need LEM_OIDC_DISPLAY_NAME '^[A-Za-z0-9 ()._-]{1,40}$' "a display name"
          lem_need LEM_OIDC_EMAIL_TRUSTED '^(true|false)$' "true or false"
          ;;
        *) lem_die "$LEM_ENV: LEM_PROVIDERS: unknown provider $p (google, github, oidc)" ;;
      esac
    done
    # The relay budget is display only.
    LEM_ADMIN_DASHBOARD="${LEM_ADMIN_DASHBOARD:-off}"
    lem_need LEM_ADMIN_DASHBOARD '^(on|off)$' "on or off"
    LEM_PLANS="${LEM_PLANS:-}"
    lem_need LEM_PLANS '^(free|unlimited)?$' "free (the free plan) or unlimited (sharing and publishing not limited), or unset for no plans block"
    LEM_ABUSE_CONTACT="${LEM_ABUSE_CONTACT:-}"
    lem_need LEM_ABUSE_CONTACT '^([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)?$' "an email address (abuse@example.org) or empty"
    LEM_SHARING="${LEM_SHARING:-off}"
    lem_need LEM_SHARING '^(on|off)$' "on or off"
    if [ "$LEM_SHARING" = on ] && [ "$LEM_PLANS" != free ] && [ "$LEM_PLANS" != unlimited ]; then
      lem_die "$LEM_ENV: LEM_SHARING=on needs LEM_PLANS=free (the hosted service's limits) or LEM_PLANS=unlimited (no limits, chosen on purpose)"
    fi
    if [ "$LEM_SHARING" = on ] && [ -z "$LEM_ABUSE_CONTACT" ]; then
      lem_die "$LEM_ENV: LEM_SHARING=on needs LEM_ABUSE_CONTACT: set it to the mailbox that answers abuse reports (abuse@example.org)"
    fi
    LEM_OWN_TABS="${LEM_OWN_TABS:-off}"
    lem_need LEM_OWN_TABS '^(on|off)$' "on or off"
    LEM_LOCK="${LEM_LOCK:-off}"
    lem_need LEM_LOCK '^(on|off)$' "on or off"
    LEM_ENGINE_RELEASE="${LEM_ENGINE_RELEASE:-}"
    lem_need LEM_ENGINE_RELEASE '^(v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8}))?$' "a stable release vX.Y.Z, or empty"
    LEM_STAGING="${LEM_STAGING:-off}"
    lem_need LEM_STAGING '^(on|off)$' "on or off"
    LEM_STAGING_URL="${LEM_STAGING_URL:-https://staging.lem.gg}"
    lem_need LEM_STAGING_URL "$LEM_RE_URL" "an https URL (staging's dashboard)"
    LEM_ADMIN_RELAY_BUDGET="${LEM_ADMIN_RELAY_BUDGET:-}"
    [[ "$LEM_ADMIN_RELAY_BUDGET" =~ ^([1-9][0-9]{0,8}(MB|GB))?$ ]] ||
      lem_die "$LEM_ENV: LEM_ADMIN_RELAY_BUDGET must be empty or a whole number of MB or GB (900GB)"
    LEM_ACME_DNS="${LEM_ACME_DNS:-route53}"
    lem_need LEM_ACME_DNS '^[a-z0-9]{2,32}$' "a lego DNS provider code (route53)"
    if [ "$LEM_ACME_DNS" = route53 ]; then
      lem_need LEM_AWS_HOSTED_ZONE_ID "$LEM_RE_ZONE" "a Route 53 hosted zone id"
    fi
    LEM_ORIGIN_ACME_CNAME="${LEM_ORIGIN_ACME_CNAME:-}"
    LEM_ORIGIN_SUFFIX_OWNED="${LEM_ORIGIN_SUFFIX_OWNED:-}"
    lem_need LEM_ORIGIN_SUFFIX_OWNED '^(yes)?$' "yes (the suffix is your own public suffix list entry) or empty"
    lem_check_acme_cname
    LEM_ORIGIN_ACME_RECORD="${LEM_ORIGIN_ACME_CNAME:-_acme-challenge.$LEM_ORIGIN_SUFFIX}"
    export LEM_ORIGIN_ACME_CNAME LEM_ORIGIN_ACME_RECORD
  else
    if [ -n "$LEM_TURN_ALLOWANCE" ] && { [ -z "${LEM_ALLOW_NO_IMAGE:-}" ] || [ -n "${LEM_CONTROL_IMAGE:-}" ]; }; then
      lem_need LEM_CONTROL_IMAGE "$LEM_RE_IMAGE" "an image pinned by digest (the relay meter runs it)"
    fi
    lem_need LEM_BYTE_STOP_GB "$LEM_RE_INT" "a number of GB"
    lem_need LEM_WARN_PORT "$LEM_RE_INT" "a port"
    lem_need LEM_TURN_TOTAL_QUOTA "$LEM_RE_INT" "a number"
    [[ "${LEM_TURN_DENIED_PEERS:-}" =~ $LEM_RE_RANGES ]] || lem_die "$LEM_ENV: LEM_TURN_DENIED_PEERS: first-last ranges, space-separated"
    [[ "${LEM_TURN_ALLOWED_PEERS:-}" =~ $LEM_RE_RANGES ]] || lem_die "$LEM_ENV: LEM_TURN_ALLOWED_PEERS: first-last ranges, space-separated"
  fi
  LEM_PROJECT="${LEM_PROJECT:-lem-$LEM_ROLE}"
  local dir="$LEM_BUNDLE/deploy/control"
  [ "$LEM_ROLE" = turn ] && dir="$LEM_BUNDLE/deploy/turn"
  LEM_COMPOSE=(docker compose --project-name "$LEM_PROJECT" --project-directory "$dir" --file "$dir/compose.yaml")
  local f
  for f in ${LEM_COMPOSE_OVERRIDES:-}; do LEM_COMPOSE+=(--file "$f"); done
  LEM_COMPOSE+=(--env-file "$LEM_PINS" --env-file "$LEM_ENV")
  export LEM_PROJECT
}

lem_compose() { "${LEM_COMPOSE[@]}" "$@"; }

lem_gate_open() { [ -d "$LEM_GATE" ]; }

# A host without cloud-init has neither file: "none" on both sides, and the
# gate stays as it is.
LEM_INSTANCE_ID_FILE="${LEM_INSTANCE_ID_FILE:-/var/lib/cloud/data/instance-id}"
LEM_RECORDED_ID_FILE="${LEM_RECORDED_ID_FILE:-$LEM_ETC/instance-id}"
lem_current_instance_id() { cat "$LEM_INSTANCE_ID_FILE" 2>/dev/null || echo none; }

lem_gate_close() {
  rm -rf "$LEM_GATE"
  printf '%s\n' "restore in progress ($1): run /opt/lem/deploy/bin/lem-restore (docs/operations/backup-restore.md)" \
    >"$LEM_ETC/RESTORE-IN-PROGRESS"
  if [ -n "${LEM_GATE_HOOK:-}" ]; then "$LEM_GATE_HOOK" close; fi
}
lem_gate_reopen() {
  install -d -m 0755 "$LEM_GATE"
  lem_current_instance_id >"$LEM_RECORDED_ID_FILE.new" && mv "$LEM_RECORDED_ID_FILE.new" "$LEM_RECORDED_ID_FILE"
  rm -f "$LEM_ETC/RESTORE-IN-PROGRESS"
  if [ -n "${LEM_GATE_HOOK:-}" ]; then "$LEM_GATE_HOOK" open; fi
}

# Dedicated uids: provision.sh refuses a host account that holds one, so that
# no host process owns a secret by accident.
LEM_UID_CONTROL=10001 LEM_UID_NGINX=64101 LEM_UID_TURN=64534

# The host firewall's output chain for coturn's uid. coturn allows its own
# address as a peer whatever its deny list says, so without these rules a
# TURN credential reaches every listener on the host; a failed `nft -f` at
# boot or another firewall's `flush ruleset` removes them without a word.
# Three chains are compared: the one loaded (L), the one the last
# provision.sh installed (I) and the bundle's template (T).

lem_nft_norm() { sed -e 's/^[[:space:]]*//' -e '/^$/d' -e '/^#/d'; }

lem_nft_chain() {
  [ -r "$1" ] || return 0
  sed -n '/^\tchain output {$/,/^\t}$/p' "$1" | sed "s/@LEM_UID_TURN@/$LEM_UID_TURN/g"
}

lem_nft_scratch() {
  if [ -n "${LEM_NFT_SCRATCH:-}" ]; then
    "$LEM_NFT_SCRATCH" <"$1"
    return
  fi
  command -v unshare >/dev/null 2>&1 || return 1
  unshare -n sh -c '"$0" -f "$1" && "$0" list chain inet lem_host output' "${LEM_NFT:-nft}" "$1" 2>/dev/null
}

lem_nft_ref() {
  local tmp out=""
  tmp="$(mktemp)"
  printf 'table inet lem_host {\n%s\n}\n' "$1" >"$tmp"
  out="$(lem_nft_scratch "$tmp")" || out=""
  rm -f "$tmp"
  [ -n "$out" ] || return 1
  lem_nft_norm <<<"$out"
}
lem_nft_text() { printf 'table inet lem_host {\n%s\n}\n' "$1" | lem_nft_norm; }

lem_nft_diff() {
  local miss extra
  miss="$(grep -vxF -f <(printf '%s\n' "$2") <<<"$1" | paste -sd '|' || true)"
  extra="$(grep -vxF -f <(printf '%s\n' "$1") <<<"$2" | paste -sd '|' || true)"
  if [ -n "$miss$extra" ]; then
    echo "missing: ${miss:-none}, unexpected: ${extra:-none}"
  else
    echo "the same lines in another order"
  fi
}

# lem_nft_installed_differs: also when that cannot be told, so that
# provision.sh reloads (an atomic reload).
lem_nft_installed_differs() {
  local nft="${LEM_NFT:-nft}" have want
  have="$("$nft" list table inet lem_host 2>/dev/null)" || return 0
  command -v unshare >/dev/null 2>&1 || return 0
  want="$(unshare -n sh -c '"$0" -f "$1" && "$0" list table inet lem_host' "$nft" "$1" 2>/dev/null)" || return 0
  [ -n "$have" ] && [ -n "$want" ] || return 0
  [ "$(lem_nft_norm <<<"$have")" != "$(lem_nft_norm <<<"$want")" ]
}

# lem_nft_older T I: I is an earlier Lem template's chain of T: every line of
# I is one of T's, and I has T's output hook and its metadata rule. One with
# a rule T lacks (an accept before the drops) is not.
lem_nft_older() {
  local hook meta
  hook="$(grep -m1 'hook output' <<<"$1")"
  meta="$(grep -m1 '169\.254\.169\.254' <<<"$1")"
  [ -n "$hook" ] && [ -n "$meta" ] || return 1
  [ -z "$(grep -vxF -f <(printf '%s\n' "$1") <<<"$2")" ] && grep -qxF -- "$hook" <<<"$2" && grep -qxF -- "$meta" <<<"$2"
}

# lem_turn_firewall_state: STATE, HOW and WHY, tab-separated. Each chain is
# loaded into a throwaway network namespace and listed by this host's nft,
# so how this nft prints a rule does not matter; where that cannot be done
# the texts are compared, and WHY says so. STATE:
#   ok       L is T, and I is T.
#   stale    L is T, I is not (a reboot would load I): run, warn.
#   pending  L is I, and I is an earlier Lem template's: an upgrade half done.
#            Warn; lem-up refuses to start coturn and leaves a running one.
#   stop     anything else (flushed, a failed load, edited by hand): coturn
#            is stopped.
lem_turn_firewall_state() {
  local nft="${LEM_NFT:-nft}" tpl="$LEM_BUNDLE/deploy/host/nftables.nft.template" inst="$LEM_ETC/nftables.nft"
  local ct ci have hv rt ri="" how=namespace state why note=""
  if ! command -v "$nft" >/dev/null 2>&1; then
    printf 'stop\t-\t%s\n' "nft is not installed, so nothing is loaded and nothing can be checked (deploy/host/provision.sh installs it)"
    return 0
  fi
  ct="$(lem_nft_chain "$tpl")"
  if [ "$(grep -c "^[[:space:]]*meta skuid $LEM_UID_TURN " <<<"$ct")" -lt 5 ]; then
    printf 'stop\t-\t%s\n' "fewer than 5 rules for coturn's uid in the template's output chain ($tpl)"
    return 0
  fi
  if ! have="$("$nft" list chain inet lem_host output 2>/dev/null)" || [ -z "$have" ]; then
    printf 'stop\t-\t%s\n' "the chain inet lem_host output is not loaded (sudo systemctl reload-or-restart lem-nftables)"
    return 0
  fi
  hv="$(lem_nft_norm <<<"$have")"
  ci="$(lem_nft_chain "$inst")"
  if rt="$(lem_nft_ref "$ct")"; then
    if [ -n "$ci" ]; then ri="$(lem_nft_ref "$ci")" || ri="$(lem_nft_text "$ci")"; fi
  else
    how=text
    rt="$(lem_nft_text "$ct")"
    if [ -n "$ci" ]; then ri="$(lem_nft_text "$ci")"; fi
    note=" (the template's chain could not be loaded into a throwaway network namespace here, so the template's text was compared: another nft release may print the same rules otherwise)"
  fi
  if [ "$hv" = "$rt" ]; then
    if [ "$ri" = "$rt" ]; then
      printf 'ok\t%s\t\n' "$how"
      return 0
    fi
    state=stale
    why="the loaded chain is the template's, but $inst is not, and a reboot would load that one: run sudo deploy/host/provision.sh"
  elif [ -n "$ri" ] && [ "$hv" = "$ri" ] && lem_nft_older "$rt" "$ri"; then
    state=pending
    why="the loaded chain is $inst's, from an earlier provision.sh, not this bundle's template ($(lem_nft_diff "$rt" "$ri")): run sudo deploy/host/provision.sh, which loads it. Until then lem-up starts no coturn and the self-check stops none for it"
  elif [ -n "$ri" ] && [ "$hv" = "$ri" ]; then
    state=stop
    why="the loaded chain is $inst's, which is not an earlier Lem template's ($(lem_nft_diff "$rt" "$ri"): a rule the template lacks, or no output hook or metadata rule): run sudo deploy/host/provision.sh, which installs and loads the template's"
  else
    state=stop
    why="the loaded chain inet lem_host output is neither the template's nor $inst's (against the template, $(lem_nft_diff "$rt" "$hv"))$note: reload it with sudo systemctl reload-or-restart lem-nftables after deploy/host/provision.sh"
    note=""
  fi
  # One line, no semicolons: the self-check joins its warnings with them.
  printf '%s\t%s\t%s\n' "$state" "$how" "$(printf '%s%s' "$why" "$note" | tr ';\t' ', ')"
}

# lem_reserved_ports_merge RESERVED RANGE: the value is one list for the
# whole host, so an operator's own reservations are kept.
lem_reserved_ports_merge() {
  local reserved="${1// /}" range="$2" s lo hi
  local -a spans=()
  [[ "$range" =~ ^[0-9]+-[0-9]+$ ]] || return 1
  IFS=, read -ra spans <<<"$reserved"
  for s in "${spans[@]}"; do
    lo="${s%-*}" hi="${s#*-}"
    [[ "$lo" =~ ^[0-9]+$ && "$hi" =~ ^[0-9]+$ ]] || continue
    if [ "$lo" -le "${range%-*}" ] && [ "$hi" -ge "${range#*-}" ]; then
      echo "$reserved"
      return 0
    fi
  done
  echo "${reserved:+$reserved,}$range"
}

# By compose labels: the byte stop and the failure signal must act even when
# lem.env's compose interpolation cannot (no addresses).
lem_stop_service() {
  local ids
  ids="$(docker ps -q --filter "label=com.docker.compose.project=$LEM_PROJECT" \
    --filter "label=com.docker.compose.service=$1")" || return 1
  [ -z "$ids" ] || docker stop $ids >/dev/null
}

lem_running() {
  local id
  id="$(lem_compose ps --quiet --status running "$1" 2>/dev/null)" || return 1
  [ -n "$id" ]
}

# lem_turn_addresses: a rebuilt instance has a new private address, so this
# runs at every start. The last good metadata answer is kept for this boot: a
# metadata blip then costs nothing, and a rebuilt instance never reuses an
# old one (new instance id).
lem_turn_addresses() {
  [ "$LEM_ROLE" = turn ] || return 0
  local cache="$LEM_STATE_DIR/turn-addresses" id
  id="$(lem_current_instance_id)"
  if [ -z "${LEM_TURN_PUBLIC_IP:-}" ] || [ -z "${LEM_TURN_PRIVATE_IP:-}" ]; then
    local tok md="${LEM_IMDS:-http://169.254.169.254/latest}" curl="${LEM_IMDS_CURL:-curl}" pub="" priv=""
    if tok="$("$curl" -fsS -m 3 -X PUT "$md/api/token" -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null)"; then
      pub="$("$curl" -fsS -m 3 -H "X-aws-ec2-metadata-token: $tok" "$md/meta-data/public-ipv4" 2>/dev/null || true)"
      priv="$("$curl" -fsS -m 3 -H "X-aws-ec2-metadata-token: $tok" "$md/meta-data/local-ipv4" 2>/dev/null || true)"
    fi
    if [ -z "$pub" ] || [ -z "$priv" ]; then
      if [ -f "$cache" ] && read -r cid pub priv <"$cache" && [ "$cid" = "$id" ]; then
        lem_say "no instance metadata now: using this instance's last addresses ($pub $priv)"
      else
        lem_die "no instance metadata: set LEM_TURN_PUBLIC_IP and LEM_TURN_PRIVATE_IP in $LEM_ENV"
      fi
    fi
    [ -n "${LEM_TURN_PUBLIC_IP:-}" ] || LEM_TURN_PUBLIC_IP="$pub"
    [ -n "${LEM_TURN_PRIVATE_IP:-}" ] || LEM_TURN_PRIVATE_IP="$priv"
  fi
  if install -d -m 0700 "$LEM_STATE_DIR" 2>/dev/null; then
    printf '%s %s %s\n' "$id" "$LEM_TURN_PUBLIC_IP" "$LEM_TURN_PRIVATE_IP" >"$cache" 2>/dev/null || true
  fi
  lem_need LEM_TURN_PUBLIC_IP "$LEM_RE_IPV4" "an IPv4 address (or empty, for the instance metadata)"
  lem_need LEM_TURN_PRIVATE_IP "$LEM_RE_IPV4" "an IPv4 address (or empty, for the instance metadata)"
  export LEM_TURN_PUBLIC_IP LEM_TURN_PRIVATE_IP
}

# lem_render_template: values are already checked by lem_load, none holds a
# quote or backslash.
lem_render_template() {
  local s name
  s="$(cat "$1")" || return 1
  while [[ "$s" =~ @(LEM_[A-Z0-9_]+)@ ]]; do
    name="${BASH_REMATCH[1]}"
    [ -n "${!name+x}" ] || { echo "lem: $1: $name is not set" >&2; return 1; }
    s="${s//@$name@/${!name}}"
  done
  printf '%s\n' "$s"
}

# The admin dashboard's socket directory. On: 2750, group lem-admin (setgid:
# the socket gets the group), so the SSH logins in lem-admin can connect and
# no other host user can. Off: 0700 root. On persistent storage, not /run:
# after a reboot Docker restarts lem-control before lem-up runs, and the bind
# mount's source must still be there. A socket or token left from before a
# reboot is harmless: lem-control replaces both when it starts.
LEM_ADMIN_DIR="${LEM_ADMIN_DIR:-/var/lib/lem/admin}"
LEM_ADMIN_GROUP=lem-admin
lem_admin_dir() {
  [ "$LEM_ROLE" = cp ] || return 0
  if [ "${LEM_ADMIN_DASHBOARD:-off}" != on ]; then
    if [ -n "${LEM_TEST:-}" ]; then install -d -m 0700 "$LEM_ADMIN_DIR"; else install -d -m 0700 -o 0 -g 0 "$LEM_ADMIN_DIR"; fi
    # Five digits: GNU chmod keeps a directory's setgid bit otherwise.
    chmod 00700 "$LEM_ADMIN_DIR"
    rm -f "$LEM_ADMIN_DIR/admin.sock" "$LEM_ADMIN_DIR/admin.token"
    return 0
  fi
  if [ -n "${LEM_TEST:-}" ]; then
    install -d -m 2750 "$LEM_ADMIN_DIR"
  else
    getent group "$LEM_ADMIN_GROUP" >/dev/null || groupadd --system "$LEM_ADMIN_GROUP" ||
      lem_die "could not create the group $LEM_ADMIN_GROUP"
    install -d -m 2750 -o "$LEM_UID_CONTROL" -g "$LEM_ADMIN_GROUP" "$LEM_ADMIN_DIR"
    chown "$LEM_UID_CONTROL:$LEM_ADMIN_GROUP" "$LEM_ADMIN_DIR"
    if [ -z "$(getent group "$LEM_ADMIN_GROUP" | cut -d: -f4)" ]; then
      lem_say "the admin dashboard is on, but no login is in the group $LEM_ADMIN_GROUP: run \`sudo usermod -aG $LEM_ADMIN_GROUP <your SSH user>\` once, then log in again (docs/operations/admin-dashboard.md)"
    fi
  fi
  chmod 2750 "$LEM_ADMIN_DIR"
}

LEM_COTURN_LOG_DIR="${LEM_COTURN_LOG_DIR:-/var/log/lem-coturn}"
LEM_METER_DIR="${LEM_METER_DIR:-/var/lib/lem/meter}"

lem_meter_on() { [ "$LEM_ROLE" = turn ] && [ -n "${LEM_TURN_ALLOWANCE:-}" ]; }

# lem_rotate_coturn_log [MB]: the meter drains turn.log.1 before it moves to
# the new log. With MB, only if turn.log is larger: verbose logging under a
# flood could otherwise fill the disk.
LEM_COTURN_LOG_MAX_MB="${LEM_COTURN_LOG_MAX_MB:-200}"
lem_rotate_coturn_log() {
  local f="$LEM_COTURN_LOG_DIR/turn.log" size
  [ -f "$f" ] || return 0
  if [ -n "${1:-}" ]; then
    size="$(stat -c %s "$f")"
    [ "$size" -gt $(($1 * 1000000)) ] || return 0
  fi
  rm -f "$f.1"
  mv "$f" "$f.1"
  if lem_running coturn; then lem_compose kill -s HUP coturn >/dev/null; fi
  echo "coturn's log rotated${1:+ (over $1 MB)}"
}

lem_cert_name() { if [ "$LEM_ROLE" = cp ]; then echo cp; else echo turn; fi; }

# lem_frames_same_site: lem-control decides by the public suffix list and
# logs at start; this is the common case, for lem-render's warning only.
lem_frames_same_site() {
  local parent="${LEM_APP_HOST#*.}"
  case "$parent" in *.*) ;; *) return 1 ;; esac
  [ "$LEM_ORIGIN_SUFFIX" = "$parent" ] || [[ "$LEM_ORIGIN_SUFFIX" == *".$parent" ]]
}

# lem_check_acme_cname: lego's key may replace the whole TXT set at that
# name, so it is never one that holds other TXT records (an apex, _dmarc, a
# DKIM selector, the dashboard, the relay).
lem_check_acme_cname() {
  local c="${LEM_ORIGIN_ACME_CNAME:-}"
  [ -n "$c" ] || return 0
  lem_need LEM_ORIGIN_ACME_CNAME '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.acme(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){2,}$' \
    "empty, or a name kept for the frames' challenge, <label>.acme.<zone> (e.g. lemhost-app.acme.lem.gg: the target of the _acme-challenge.$LEM_ORIGIN_SUFFIX CNAME)"
  case "$c" in
    "$LEM_APP_HOST" | "$LEM_TURN_HOST" | *".$LEM_ORIGIN_SUFFIX")
      lem_die "$LEM_ENV: LEM_ORIGIN_ACME_CNAME ($c) must be a name of its own: not the dashboard, the relay, or a name under LEM_ORIGIN_SUFFIX" ;;
  esac
}

# lem_cert_missing PEM [HOST SUFFIX]: prints why and fails unless the
# certificate covers HOST and a label under SUFFIX. Without openssl it fails:
# nothing to check with is never "covered".
lem_cert_missing() {
  local h host="${2-$LEM_APP_HOST}" suffix="${3-$LEM_ORIGIN_SUFFIX}"
  [ "$LEM_ROLE" = cp ] || return 0
  if ! command -v openssl >/dev/null 2>&1; then
    echo "cannot be checked: openssl is not installed on this host"
    return 1
  fi
  for h in "$host" "aaaaaaaaaaaaaaaaaaaaa.$suffix"; do
    if ! openssl x509 -noout -checkhost "$h" <<<"$1" 2>/dev/null | grep ' does match certificate' >/dev/null; then
      echo "does not cover $h"
      return 1
    fi
  done
}

# lem_nginx_env KEY: nginx renders its server_name from its creation
# environment at every start, so these are the names it serves until lem-up
# recreates it, whatever lem.env says now.
lem_nginx_env() {
  local id
  id="$(lem_compose ps --all --quiet nginx 2>/dev/null)" && [ -n "$id" ] || return 1
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n "s/^$1=//p"
}

# lem_stun_problem: without STUN neither end learns its public address, so no
# connection from outside a machine's own network works, while /healthz,
# sign-in and the engines' control channel all look fine. Exit status 3 from
# the probe is a STUN failure; any other prints nothing: only a missing
# answer warns.
lem_stun_problem() {
  [ "$LEM_ROLE" = cp ] || return 0
  local out rc=0
  out="$(timeout 60 "${LEM_COMPOSE[@]}" --profile probe run --rm --no-deps -T probe "$LEM_TURN_HOST:3478" 2>/dev/null)" || rc=$?
  [ "$rc" = 3 ] || return 0
  out="$(head -n 1 <<<"$out" | tr -cd '[:alnum:] .,:-')"
  echo "STUN at $LEM_TURN_HOST:3478: ${out:-no answer}: no terminal or app can connect from outside the machine's own network. Run the relay at that name, or fix LEM_TURN_HOST (docs/operations/self-host.md, \"Relay and STUN\")"
}

# Through a one-off lego container, so it works whether the serving container
# runs or not.
lem_cert_cat() {
  lem_compose --profile acme run --rm --no-deps -T --entrypoint cat lego "/data/certificates/$(lem_cert_name).crt" 2>/dev/null
}
