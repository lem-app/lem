# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Sourced by every deploy/bin/ script (ADR-0006 R-1). It loads and checks
# /etc/lem/lem.env, and builds the one compose command line the instance
# uses: its compose file, deploy/pins.env then lem.env as env files, its
# project name. Everything the scripts do to containers goes through
# lem_compose, so the bundle test (scripts/bundle-test.sh) runs these same
# scripts against its own projects by setting the variables below.
#
#   LEM_ENV       the variables file (default /etc/lem/lem.env)
#   LEM_BUNDLE    the bundle checkout (default: this file's ../..)
#   LEM_GATE      the restore gate directory (default /etc/lem/enabled)
#   LEM_ETC       the configuration directory (default /etc/lem)
#   LEM_STATE_DIR the self-check's state (default /var/lib/lem/selfcheck)
#   LEM_ADMIN_DIR the admin dashboard's socket directory (default /var/lib/lem/admin)
#   LEM_PROJECT   the compose project (default lem-cp or lem-turn)
#   LEM_COMPOSE_OVERRIDES  extra compose files, space-separated (tests only)
# ---------------------------------------------------------------------------

LEM_BUNDLE="${LEM_BUNDLE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
LEM_ENV="${LEM_ENV:-/etc/lem/lem.env}"
LEM_GATE="${LEM_GATE:-/etc/lem/enabled}"
LEM_ETC="${LEM_ETC:-/etc/lem}"
LEM_STATE_DIR="${LEM_STATE_DIR:-/var/lib/lem/selfcheck}"
LEM_PINS="$LEM_BUNDLE/deploy/pins.env"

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

# lem_env_format FILE fails unless every line is blank, a comment, KEY=word
# or KEY="words": no $, backquote or backslash, so that bash and compose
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

# The checks, one regular expression per kind of value.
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

# lem_load reads and checks lem.env, then sets LEM_PROJECT and the compose
# command. Every script calls it first.
lem_load() {
  [ -f "$LEM_ENV" ] || lem_die "$LEM_ENV is missing: copy deploy/lem.env.example there and fill it in"
  if [ -z "${LEM_TEST:-}" ]; then
    # Root's, and nobody else may write it (it is sourced by root).
    [ "$(stat -c %u "$LEM_ENV")" = 0 ] || lem_die "$LEM_ENV must be owned by root"
    case "$(stat -c %a "$LEM_ENV")" in
      600 | 400 | 640 | 644) ;;
      *) lem_die "$LEM_ENV must be mode 0600" ;;
    esac
  fi
  lem_env_format "$LEM_ENV" || exit 1
  # Whether this is staging is lem.env's to say, never the caller's
  # environment's (lem-staging-pull, lem-promote, lem-render).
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
  # The relay allowance (ADR-0006 Appendix C): empty is unlimited.
  LEM_TURN_ALLOWANCE="${LEM_TURN_ALLOWANCE:-}"
  [[ "$LEM_TURN_ALLOWANCE" =~ ^([1-9][0-9]{0,8}(MB|GB))?$ ]] ||
    lem_die "$LEM_ENV: LEM_TURN_ALLOWANCE must be empty or a whole number of MB or GB (20GB)"
  export LEM_TURN_ALLOWANCE
  # The allowance for what is shared with a user (ADR-0015 §8.4), the CP's
  # alone: empty is the same as LEM_TURN_ALLOWANCE.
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
    # provision.sh runs before the image is there (LEM_ALLOW_NO_IMAGE).
    if [ -z "${LEM_ALLOW_NO_IMAGE:-}" ] || [ -n "${LEM_CONTROL_IMAGE:-}" ]; then
      lem_need LEM_CONTROL_IMAGE "$LEM_RE_IMAGE" "an image pinned by digest (repo@sha256:... or sha256:<id>)"
    fi
    case "${LEM_SIGNUP:-}" in
      allowlist | open) ;;
      *) lem_die "$LEM_ENV: LEM_SIGNUP must be allowlist or open (ADR-0006 §7.2: no default)" ;;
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
    # The admin dashboard (ADR-0012): off unless on; its relay budget is
    # display only (the TURN instance's LEM_BYTE_STOP_GB, as 900GB).
    LEM_ADMIN_DASHBOARD="${LEM_ADMIN_DASHBOARD:-off}"
    lem_need LEM_ADMIN_DASHBOARD '^(on|off)$' "on or off"
    # The plans block (ADR-0011 §10.3, ruling of 2026-12-04): no silent
    # default. Unset or empty: no block (not limited, lem-control warns);
    # otherwise free or unlimited, said explicitly.
    LEM_PLANS="${LEM_PLANS:-}"
    lem_need LEM_PLANS '^(free|unlimited)?$' "free (ADR-0011's free plan) or unlimited (sharing and publishing not limited), or unset for no plans block"
    # The abuse mailbox every refused report names (ADR-0011 §12.3): an
    # email address, or empty for none.
    LEM_ABUSE_CONTACT="${LEM_ABUSE_CONTACT:-}"
    lem_need LEM_ABUSE_CONTACT '^([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)?$' "an email address (abuse@example.org) or empty"
    # Sharing between Lem users (ADR-0010): off unless on. On needs a plans
    # block chosen on purpose (free or unlimited) and the abuse mailbox that
    # refused reports name; lem-control refuses sharing without either too.
    LEM_SHARING="${LEM_SHARING:-off}"
    lem_need LEM_SHARING '^(on|off)$' "on or off"
    if [ "$LEM_SHARING" = on ] && [ "$LEM_PLANS" != free ] && [ "$LEM_PLANS" != unlimited ]; then
      lem_die "$LEM_ENV: LEM_SHARING=on needs LEM_PLANS=free (the hosted service's limits) or LEM_PLANS=unlimited (no limits, chosen on purpose)"
    fi
    if [ "$LEM_SHARING" = on ] && [ -z "$LEM_ABUSE_CONTACT" ]; then
      lem_die "$LEM_ENV: LEM_SHARING=on needs LEM_ABUSE_CONTACT: set it to the mailbox that answers abuse reports (abuse@example.org)"
    fi
    # Resources in their own tab (ADR-0014): off unless on. Rendered into
    # control.json only (lem-control's own LEM_OWN_TABS is a boolean, and
    # never reaches it from here). They take effect only where the frames
    # are cross-site with the dashboard; lem-render warns when they look
    # same-site, and lem-control logs so at start.
    LEM_OWN_TABS="${LEM_OWN_TABS:-off}"
    lem_need LEM_OWN_TABS '^(on|off)$' "on or off"
    # Workspaces and panes (ADR-0015 step 2): off unless on. Rendered into
    # control.json only, as LEM_OWN_TABS.
    LEM_PANES="${LEM_PANES:-off}"
    lem_need LEM_PANES '^(on|off)$' "on or off"
    # A staging instance (docs/operations/staging.md): off unless on. On,
    # the dashboard says "Staging", and deploy/bin/lem-staging-pull may run
    # here; lem-promote, production's, refuses to. Production never sets it.
    LEM_STAGING="${LEM_STAGING:-off}"
    lem_need LEM_STAGING '^(on|off)$' "on or off"
    # Where lem-promote, on production, reads what staging runs.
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
    # The frames on another registrable domain than the dashboard, whose DNS
    # is another zone (ADR-0013 §7.1, docs/operations/frame-domain.md):
    # _acme-challenge.LEM_ORIGIN_SUFFIX is a CNAME to this name, in the
    # zone LEM_AWS_HOSTED_ZONE_ID (route53) or the DNS provider's; lego
    # follows it and writes the challenge there. Empty: the suffix's own
    # _acme-challenge name, in the same zone as LEM_APP_HOST.
    LEM_ORIGIN_ACME_CNAME="${LEM_ORIGIN_ACME_CNAME:-}"
    # The suffix is the operator's own public suffix list entry
    # (control.json's origin_suffix_owned): yes or empty.
    LEM_ORIGIN_SUFFIX_OWNED="${LEM_ORIGIN_SUFFIX_OWNED:-}"
    lem_need LEM_ORIGIN_SUFFIX_OWNED '^(yes)?$' "yes (the suffix is your own public suffix list entry) or empty"
    lem_check_acme_cname
    # The one record the frames' DNS-01 challenge writes: the policy's name.
    LEM_ORIGIN_ACME_RECORD="${LEM_ORIGIN_ACME_CNAME:-_acme-challenge.$LEM_ORIGIN_SUFFIX}"
    export LEM_ORIGIN_ACME_CNAME LEM_ORIGIN_ACME_RECORD
  else
    # The relay meter is the lem-control image.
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

# lem_gate_open: the restore gate is in place (not mid-restore).
lem_gate_open() { [ -d "$LEM_GATE" ]; }

# The instance id the gate was opened on (provision.sh, lem-restore), and
# where cloud-init's local stage writes the current one before the network
# (and so before Docker) is up. A host without cloud-init has neither:
# "none" on both sides, and the gate stays as it is.
LEM_INSTANCE_ID_FILE="${LEM_INSTANCE_ID_FILE:-/var/lib/cloud/data/instance-id}"
LEM_RECORDED_ID_FILE="${LEM_RECORDED_ID_FILE:-$LEM_ETC/instance-id}"
lem_current_instance_id() { cat "$LEM_INSTANCE_ID_FILE" 2>/dev/null || echo none; }

# lem_gate_close REASON / lem_gate_reopen: remove or restore the gate.
# LEM_GATE_HOOK, if set, runs after either with "close" or "open" (the
# bundle test mirrors the gate into its volume with it; unset on a host).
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

# The container uids (dedicated: provision.sh refuses a host account that
# holds one of them, so that no host process owns a secret by accident).
LEM_UID_CONTROL=10001 LEM_UID_NGINX=64101 LEM_UID_TURN=64534

# The host firewall's output chain for coturn's uid (the `meta skuid` rules
# of deploy/host/nftables.nft.template: the metadata service, and the relay
# kept off this host's own addresses). coturn allows its own address as a
# peer whatever its deny list says, so without them a TURN credential
# reaches every listener on the host; a failed `nft -f` at boot or another
# firewall's `flush ruleset` removes them without a word (review of #299,
# S2-4). Three chains are compared: the one loaded (L), the one installed
# by the last provision.sh ($LEM_ETC/nftables.nft, which lem-nftables
# loads: I) and the bundle's template (T). lem_turn_firewall_state says
# which case holds; lem-up and lem-selfcheck act on it.
#
# Overrides, for the bundle test only: LEM_NFT (this host's nft) and
# LEM_NFT_SCRATCH (a command that loads the ruleset on its stdin into a
# throwaway network namespace and lists its inet lem_host output chain).

# lem_nft_norm: a chain listing's lines, leading blanks and comments gone.
lem_nft_norm() { sed -e 's/^[[:space:]]*//' -e '/^$/d' -e '/^#/d'; }

# lem_nft_chain FILE: the output chain of an nft file (the template, or the
# installed ruleset), coturn's uid filled in; nothing when FILE has none.
lem_nft_chain() {
  [ -r "$1" ] || return 0
  sed -n '/^\tchain output {$/,/^\t}$/p' "$1" | sed "s/@LEM_UID_TURN@/$LEM_UID_TURN/g"
}

# lem_nft_scratch FILE: the ruleset in FILE loaded into a throwaway network
# namespace by this host's nft, and its inet lem_host output chain as that
# nft prints it; fails when no namespace can be made or loaded.
lem_nft_scratch() {
  if [ -n "${LEM_NFT_SCRATCH:-}" ]; then
    "$LEM_NFT_SCRATCH" <"$1"
    return
  fi
  command -v unshare >/dev/null 2>&1 || return 1
  unshare -n sh -c '"$0" -f "$1" && "$0" list chain inet lem_host output' "${LEM_NFT:-nft}" "$1" 2>/dev/null
}

# lem_nft_ref CHAIN: CHAIN as this host's nft lists it once loaded into a
# throwaway network namespace, normalised; fails, printing nothing, when it
# cannot be loaded there.
lem_nft_ref() {
  local tmp out=""
  tmp="$(mktemp)"
  printf 'table inet lem_host {\n%s\n}\n' "$1" >"$tmp"
  out="$(lem_nft_scratch "$tmp")" || out=""
  rm -f "$tmp"
  [ -n "$out" ] || return 1
  lem_nft_norm <<<"$out"
}
# lem_nft_text CHAIN: CHAIN's own text, normalised (no namespace).
lem_nft_text() { printf 'table inet lem_host {\n%s\n}\n' "$1" | lem_nft_norm; }

# lem_nft_diff WANT HAVE: how HAVE differs from WANT, in one line.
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

# lem_nft_installed_differs FILE: the loaded inet lem_host table is not
# what FILE loads, each listed by this host's nft (FILE loaded into a
# throwaway network namespace); also when that cannot be told (nothing
# loaded, no namespace), so that provision.sh reloads (an atomic reload).
lem_nft_installed_differs() {
  local nft="${LEM_NFT:-nft}" have want
  have="$("$nft" list table inet lem_host 2>/dev/null)" || return 0
  command -v unshare >/dev/null 2>&1 || return 0
  want="$(unshare -n sh -c '"$0" -f "$1" && "$0" list table inet lem_host' "$nft" "$1" 2>/dev/null)" || return 0
  [ -n "$have" ] && [ -n "$want" ] || return 0
  [ "$(lem_nft_norm <<<"$have")" != "$(lem_nft_norm <<<"$want")" ]
}

# lem_nft_older T I: the listed chain I is an earlier Lem template's of the
# listed chain T: every line of I is one of T's, and I has T's output hook
# and its metadata rule (the pre-amendment chain was those two alone). An
# empty chain, or one with a rule T lacks (an accept before the drops), is
# not.
lem_nft_older() {
  local hook meta
  hook="$(grep -m1 'hook output' <<<"$1")"
  meta="$(grep -m1 '169\.254\.169\.254' <<<"$1")"
  [ -n "$hook" ] && [ -n "$meta" ] || return 1
  [ -z "$(grep -vxF -f <(printf '%s\n' "$1") <<<"$2")" ] && grep -qxF -- "$hook" <<<"$2" && grep -qxF -- "$meta" <<<"$2"
}

# lem_turn_firewall_state: one line, STATE, HOW and WHY separated by tabs.
# The template's chain, and the installed one, are each loaded into a
# throwaway network namespace and listed by this host's own nft (HOW
# "namespace"), so how this nft prints a rule does not matter, and a rule
# missing, a rule added (an accept before the drops) or the chain without
# its output hook each counts. Where the template's cannot be loaded there
# (no privilege, no unshare) both texts are compared (HOW "text"), and WHY
# says so. STATE:
#   ok       L is T, and I is T.
#   stale    L is T, I is not (a reboot would load I): start and run, warn.
#   pending  L is I, and I is an earlier Lem template's (lem_nft_older): the
#            bundle is newer than the last provision.sh (an upgrade half
#            done). Warn; coturn is neither stopped nor started for it:
#            lem-up refuses to start it, and leaves a running one alone. An
#            I without the own-host rules (a host provisioned before them)
#            counts too: L is then what that host ran before this bundle,
#            nothing was removed. An I edited otherwise is a stop.
#   stop     anything else: nft not installed, the chain not loaded, or L
#            neither T nor I (flushed, a failed load, edited by hand), or
#            a template without its 5 rules. coturn is stopped.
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

# lem_reserved_ports_merge RESERVED RANGE: net.ipv4.ip_local_reserved_ports
# with the relay RANGE (first-last) in it, from RESERVED, the host's value
# as sysctl prints it (comma-separated ports and first-last spans, maybe
# empty). The value is one list for the whole host, so an operator's own
# reservations are kept: RESERVED as it is when one span already covers
# RANGE, else RESERVED with RANGE added (provision.sh, review of #304 S3-14).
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

# lem_stop_service SERVICE: stop that service's container by its compose
# labels: works without lem.env's compose interpolation (the byte stop and
# the failure signal must act even when the addresses cannot be had).
lem_stop_service() {
  local ids
  ids="$(docker ps -q --filter "label=com.docker.compose.project=$LEM_PROJECT" \
    --filter "label=com.docker.compose.service=$1")" || return 1
  [ -z "$ids" ] || docker stop $ids >/dev/null
}

# lem_running SERVICE: its container is running.
lem_running() {
  local id
  id="$(lem_compose ps --quiet --status running "$1" 2>/dev/null)" || return 1
  [ -n "$id" ]
}

# lem_turn_addresses fills LEM_TURN_PUBLIC_IP and LEM_TURN_PRIVATE_IP from
# the instance metadata (IMDSv2) when lem.env leaves them empty, and
# exports them for compose. A rebuilt instance has a new private address,
# so this runs at every start (ADR-0006 §3.1). The last good answer is kept
# (LEM_STATE_DIR/turn-addresses) for this boot: a metadata blip then costs
# nothing, and a rebuilt instance never reuses an old one (new instance id).
lem_turn_addresses() {
  [ "$LEM_ROLE" = turn ] || return 0
  local cache="$LEM_STATE_DIR/turn-addresses" id
  id="$(lem_current_instance_id)"
  if [ -z "${LEM_TURN_PUBLIC_IP:-}" ] || [ -z "${LEM_TURN_PRIVATE_IP:-}" ]; then
    # LEM_IMDS_CURL: the bundle test's stand-in for the metadata service.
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

# lem_render_template FILE prints FILE with every @NAME@ replaced by the
# variable NAME (only LEM_ names), and fails if any placeholder is left.
# Values are already checked by lem_load: none holds a quote or backslash.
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

# The admin dashboard's socket directory on the CP instance (ADR-0012
# §2.1), bind-mounted into lem-control at /run/lem-admin. On: 2750, owner
# lem-control's uid, group lem-admin (setgid: the socket lem-control makes
# in it gets the group; lem-control sets it 0660), so the SSH logins in
# lem-admin can connect and no other host user can. Off: 0700 root, and no
# socket or token (control.json has no "admin"). It is on persistent
# storage, not /run: after a reboot Docker restarts lem-control before
# lem-up runs, and the bind mount's source must still be there.
# Provisioning creates it; lem-up creates it too, for a host upgraded in
# place (git archive over /opt/lem, then lem-up, no re-provisioning). A
# socket or token left from before a reboot is harmless: lem-control
# replaces both when it starts. Under LEM_TEST (the bundle test, not root)
# only the mode is set: its volume stands in for the host directory, and
# it creates no group.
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

# The relay meter's directories on the TURN instance (ADR-0006 Appendix C):
# coturn's log file, which coturn writes and the meter reads, and the
# meter's state and status (read by lem-selfcheck).
LEM_COTURN_LOG_DIR="${LEM_COTURN_LOG_DIR:-/var/log/lem-coturn}"
LEM_METER_DIR="${LEM_METER_DIR:-/var/lib/lem/meter}"

# lem_meter_on: this TURN instance runs the relay meter.
lem_meter_on() { [ "$LEM_ROLE" = turn ] && [ -n "${LEM_TURN_ALLOWANCE:-}" ]; }

# lem_rotate_coturn_log [MB]: renames coturn's log to turn.log.1 (the
# previous one goes) and sends coturn SIGHUP, which opens a new turn.log;
# the meter drains the renamed file first (ADR-0006 Appendix C.2). With MB,
# only if turn.log is larger: the self-check's size bound, as verbose
# logging under a flood could otherwise fill the disk (review
# relay-allowance-1 S-3). Prints what it did; nothing if nothing to do.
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

# lem_cert_name: lego's certificate name on this instance.
lem_cert_name() { if [ "$LEM_ROLE" = cp ]; then echo cp; else echo turn; fi; }

# lem_check_acme_cname: LEM_ORIGIN_ACME_CNAME, when set, is a name kept for
# the frames' DNS-01 challenge alone (review frame-domain-move-1 S3-2).
# lego's key may replace the whole TXT set at that name
# (route53-acme-policy.json), so it is never a name that holds other TXT
# records: a zone's apex (SPF, site verification), an underscore name (_dmarc,
# a DKIM selector, another _acme-challenge), the dashboard, the relay. Its
# shape is fixed: <one label>.acme.<the zone, two labels or more>, e.g.
# lemhost-app.acme.lem.gg.
# lem_frames_same_site succeeds when the frames look same-site with the
# dashboard: LEM_ORIGIN_SUFFIX is the dashboard's parent domain or under it
# (app.example.org and u.example.org). lem-control decides by the public
# suffix list (config.CrossSite) and logs at start; this is the common case,
# for lem-render's warning only.
lem_frames_same_site() {
  local parent="${LEM_APP_HOST#*.}"
  case "$parent" in *.*) ;; *) return 1 ;; esac
  [ "$LEM_ORIGIN_SUFFIX" = "$parent" ] || [[ "$LEM_ORIGIN_SUFFIX" == *".$parent" ]]
}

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

# lem_cert_missing PEM [HOST SUFFIX] checks that the CP's certificate covers
# the dashboard (HOST, default LEM_APP_HOST) and a label under SUFFIX
# (default LEM_ORIGIN_SUFFIX: its wildcard). If not, it prints why ("does
# not cover <name>", or that it cannot check) and fails. A certificate issued
# before either changed (the frames moved to another domain,
# docs/operations/frame-domain.md) fails until lem-renew has run. Succeeds on
# the TURN instance. Without openssl on the host it fails: nothing to check
# with is never "covered" (review frame-domain-move-1 S3-8).
lem_cert_missing() {
  local h host="${2-$LEM_APP_HOST}" suffix="${3-$LEM_ORIGIN_SUFFIX}"
  [ "$LEM_ROLE" = cp ] || return 0
  if ! command -v openssl >/dev/null 2>&1; then
    echo "cannot be checked: openssl is not installed on this host"
    return 1
  fi
  for h in "$host" "aaaaaaaaaaaaaaaaaaaaa.$suffix"; do
    if ! openssl x509 -noout -checkhost "$h" <<<"$1" 2>/dev/null | grep -q ' does match certificate'; then
      echo "does not cover $h"
      return 1
    fi
  done
}

# lem_nginx_env KEY prints KEY's value in the environment the CP's nginx
# container was created with, and fails when there is no such container.
# nginx renders its server_name from LEM_APP_HOST and LEM_ORIGIN_SUFFIX
# there at every start (a restart too), so these are the names it serves
# until lem-up recreates it, whatever lem.env says now.
lem_nginx_env() {
  local id
  id="$(lem_compose ps --all --quiet nginx 2>/dev/null)" && [ -n "$id" ] || return 1
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n "s/^$1=//p"
}

# lem_stun_problem, on the CP: prints what is wrong with the STUN server
# control.json hands both ends of every connection (stun:LEM_TURN_HOST:3478,
# the relay's coturn), as seen from this host, and nothing when it answers.
# Without STUN neither end learns its public address, so no terminal or app
# connects from outside the machine's own network, while /healthz, sign-in
# and the engines' control channel all look fine. One binding request from
# the probe service (the control image, lem-control's way out, nothing
# mounted). Its exit status 3 is a STUN failure; any other (Docker, an
# image from before the probe) prints nothing: only a missing answer warns.
lem_stun_problem() {
  [ "$LEM_ROLE" = cp ] || return 0
  local out rc=0
  out="$(timeout 60 "${LEM_COMPOSE[@]}" --profile probe run --rm --no-deps -T probe "$LEM_TURN_HOST:3478" 2>/dev/null)" || rc=$?
  [ "$rc" = 3 ] || return 0
  out="$(head -n 1 <<<"$out" | tr -cd '[:alnum:] .,:-')"
  echo "STUN at $LEM_TURN_HOST:3478: ${out:-no answer}: no terminal or app can connect from outside the machine's own network. Run the relay at that name, or fix LEM_TURN_HOST (docs/operations/self-host.md, \"Relay and STUN\")"
}

# lem_cert_cat prints the certificate lego holds (nothing if none yet),
# read through a one-off lego container (lego's own data directory), so
# that it works whether the serving container runs or not, and never makes
# a second copy of a long-running service.
lem_cert_cat() {
  lem_compose --profile acme run --rm --no-deps -T --entrypoint cat lego "/data/certificates/$(lem_cert_name).crt" 2>/dev/null
}
