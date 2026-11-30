#!/bin/sh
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
# Lem's bootstrap (ADR-0005 §6.2). It only fetches a release, verifies it
# against the release key pinned below, and hands over to the verified
# binary's `lem install`, which does everything else (and verifies again).
#
#   curl -fsSL https://lem.gg/install.sh | sh
#   curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://lem.example
#
# Without --cp, `lem install` enrols the machine to the hosted service
# (https://app.lem.gg) and says so first; a self-hosted control plane needs
# --cp (and --ca-file only with it). A machine already enrolled stays where
# it is. --no-enroll installs without enrolling.
#
# At a terminal it is one run: lem install shows the enrollment code and
# asks for the consent on the controlling terminal (/dev/tty; stdin is this
# script, and lem install gets /dev/null). With no terminal at all (CI,
# ssh without -t) it stops after installing, with status 3 and the one
# command that finishes it.
#
# On macOS (ADR-0008): Apple silicon and macOS 15 or later only, a GUI login
# session for this user (launchctl print gui/<uid>), and tmux and minisign
# from Homebrew (brew install tmux minisign): the system openssl is LibreSSL,
# which cannot verify the signature. No release carries a macOS build before
# ADR-0008 phase 3: until then this script says so on a Mac and stops.
#
# Options (everything else is passed to `lem install`):
#   --version vX.Y.Z   install this release, not the latest (or LEM_VERSION)
# Environment:
#   LEM_VERSION        as --version
#   LEM_DOWNLOAD_URL   an https:// directory holding lem-release.txt, its
#                      .minisig and the tarball (a mirror); integrity comes
#                      from the signature, not from where the files are
#   LEM_VERIFIER       openssl or minisign (default: openssl when it is 3.0
#                      or later, else minisign when installed)
#
# What this protects, plainly (ADR-0005 §3): it verifies the release with
# the key pinned in this file. It protects a first install only if this
# file itself came by a trusted path: a copy you reviewed, one fetched from
# a pinned commit, or one checked with
#   minisign -Vm install.sh -P <the key below>
# against install.sh.minisig. Compare the key with the one published at
# https://lem.gg/lem-release.pub and in the GitHub repository's README.
#
# What it writes: ~/.local/lib/lem/ (0700, and the missing directories
# above it, inside HOME only) and in it one staging directory
# .staging-<random>/ holding the marker .lem-staging (first), the manifest,
# its signature, the tarball and the extracted `lem`. Nothing else, never
# /tmp, never as root. On a failure it removes its own files by name (never
# rm -r); after the hand-over `lem install` removes them.
#
# The verification (ADR-0005 §5.3), with OpenSSL 3.0 or later:
#   - the minisign public key is base64 of "Ed" || key ID (8) || Ed25519
#     key (32); it is wrapped as a DER SubjectPublicKeyInfo (the fixed
#     12-byte prefix 302a300506032b6570032100) for `openssl pkeyutl`;
#   - the signature file is exactly four lines: an untrusted comment,
#     base64 of "ED" || key ID || signature (64), "trusted comment: T",
#     and base64 of the global signature (64);
#   - the algorithm must be "ED" (BLAKE2b-512 prehashed; the legacy "Ed"
#     over the raw message is refused) and the key ID must be the pinned
#     key's;
#   - `openssl dgst -blake2b512 -binary` hashes the manifest and
#     `openssl pkeyutl -verify -pubin -rawin` checks the signature over
#     that digest (Ed25519 needs -rawin, OpenSSL 3.0+); its verdict is
#     exit status 0 AND exactly the line "Signature Verified Successfully";
#   - the global signature is checked over signature || T;
#   - only then is the manifest read: exactly one `file` line whose name is
#     the computed tarball name (an awk exact match), and that tarball's
#     size and SHA-256.
# OpenSSL in FIPS mode has no BLAKE2b: the script fails closed and says so.
# With `minisign` (the manual path for hosts without OpenSSL 3, ADR-0005
# Q9), `minisign -V -P` does the two signature checks, and the algorithm and
# key ID are still checked here.
#
# The whole script is the body of main, called on its last line, so a
# truncated download (curl | sh) executes nothing. The call is a brace
# group, `{ main "$@"; }`, so that no prefix of that line runs either: a
# bare `main "$@"` cut after `main` would run the script without its
# arguments.
# ---------------------------------------------------------------------------

main() {
	set -u
	umask 077

	# The pinned release key (ADR-0005 §5.1): minisign public key, base64.
	# Key ID 7203A5CFE7822481, of the signing-key ceremony of 2026-11-29
	# (docs/release/README.md §1, lem-release.pub); the same key is pinned
	# in internal/release/keys_production.go, and the release build refuses
	# when the two differ.
	release_key='RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA'

	releases='https://github.com/lem-app/lem/releases'

	# Whether this install.sh's release has a macOS build (ADR-0008): yes
	# since the darwin gate opened. It is one of the gate's three owners
	# (with DARWIN_IN_RELEASE in scripts/release/package.sh and lem-release's
	# DarwinReleased; lem-release verify checks this line), and while it
	# said no a Mac was told at once rather than after brew.
	macos_builds=yes

	say() { printf 'lem install.sh: %s\n' "$*" >&2; }
	die() {
		say "$*"
		cleanup
		say "nothing was installed."
		exit 1
	}

	# ---- what this run creates, so that a failure removes exactly that --
	stage=''
	lib=''
	made_lib=no made_locallib=no made_local=no
	staged_names='lem lem-release.txt lem-release.txt.minisig'
	tarball=''
	cleanup() {
		if [ -n "$stage" ] && [ -d "$stage" ] && [ ! -L "$stage" ]; then
			for n in $staged_names $tarball \
				key.der key.pem sig.bin gsig.bin gdata digest pub.bin sig.raw fetch.rc fetch.log; do
				rm -f -- "$stage/$n"
			done
			# The marker goes last, so a leftover is always recognisable.
			rm -f -- "$stage/.lem-staging"
			rmdir -- "$stage" 2>/dev/null || true
		fi
		stage=''
		# Directories this run made, innermost first, only if empty.
		[ "$made_lib" = no ] || rmdir -- "$lib" 2>/dev/null || true
		[ "$made_locallib" = no ] || rmdir -- "$HOME/.local/lib" 2>/dev/null || true
		[ "$made_local" = no ] || rmdir -- "$HOME/.local" 2>/dev/null || true
		made_lib=no made_locallib=no made_local=no
	}
	trap 'cleanup; exit 130' INT TERM HUP

	# ---- 1. who and where ------------------------------------------------
	if [ "$(id -u)" = 0 ]; then
		die "refusing to run as root: Lem installs for one user, in that user's HOME (run this as yourself, without sudo)"
	fi
	os="$(uname -s)"
	mach="$(uname -m)"
	case "$os" in
	Linux)
		goos=linux
		case "$mach" in
		x86_64 | amd64) goarch=amd64 ;;
		aarch64 | arm64) goarch=arm64 ;;
		*) die "Lem releases are for x86_64 and aarch64 only (this is $mach)" ;;
		esac
		;;
	Darwin)
		# ADR-0008 §2, §12 Q1, Q2: Apple silicon only (not under Rosetta,
		# where uname -m says x86_64), macOS 15 or later.
		goos=darwin goarch=arm64
		[ "$macos_builds" = yes ] || die "macOS support is coming; no macOS build in this release"
		[ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" != 1 ] ||
			die "this shell runs under Rosetta (x86_64 emulation): Lem on macOS is for Apple silicon, run natively (arch -arm64 /bin/sh)"
		[ "$mach" = arm64 ] || die "Lem on macOS is for Apple silicon (arm64) only; this Mac is $mach"
		macos="$(sw_vers -productVersion 2>/dev/null)"
		case "$macos" in
		[1-9][0-9] | [1-9][0-9].*) ;;
		*) die "Lem needs macOS 15 or later; this is macOS ${macos:-of an unknown version}" ;;
		esac
		[ "${macos%%.*}" -ge 15 ] || die "Lem needs macOS 15 or later; this is macOS $macos"
		;;
	*) die "Lem releases are for Linux and macOS only (this is $os)" ;;
	esac

	want_version="${LEM_VERSION:-}"
	while [ $# -gt 0 ]; do
		case "$1" in
		--version)
			[ $# -ge 2 ] || die "--version needs a value (vX.Y.Z)"
			want_version="$2"
			shift 2
			;;
		--version=*)
			want_version="${1#--version=}"
			shift
			;;
		*) break ;;
		esac
	done
	want_version="${want_version#v}"
	if [ -n "$want_version" ] && ! printf '%s\n' "$want_version" |
		grep -Eqx '(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?'; then
		die "--version: not a version: $want_version (want vX.Y.Z)"
	fi

	[ -n "$release_key" ] || die "this copy of install.sh pins no release key (a development copy): use the install.sh of a published release"

	case "${HOME:-}" in
	/?*) ;;
	*) die "HOME is not set to an absolute path" ;;
	esac
	[ -d "$HOME" ] && [ ! -L "$HOME" ] || die "HOME ($HOME) is not a directory"
	[ -O "$HOME" ] || die "HOME ($HOME) is not owned by you"

	# ---- 2. tools ---------------------------------------------------------
	pkg_hint() {
		if [ "$goos" = darwin ]; then
			printf 'brew install %s' "$1"
			return
		fi
		id_like=''
		if [ -r /etc/os-release ]; then
			id_like="$(sed -n 's/^ID=//p; s/^ID_LIKE=//p' /etc/os-release | tr -d '"' | tr '\n' ' ')"
		fi
		case " $id_like " in
		*" debian "* | *" ubuntu "*) printf 'sudo apt-get install %s' "$1" ;;
		*" rhel "* | *" fedora "* | *" centos "*) printf 'sudo dnf install %s' "$2" ;;
		*) printf 'install %s with your package manager' "$1" ;;
		esac
	}
	need() { # command, Debian package, Fedora/RHEL package
		command -v "$1" >/dev/null 2>&1 || die "$1 is required: $(pkg_hint "$2" "$3")"
	}
	if command -v curl >/dev/null 2>&1; then
		fetcher=curl
	elif command -v wget >/dev/null 2>&1; then
		fetcher=wget
		# The redirect check below reads GNU Wget 1.x's log; any other wget
		# (wget2, busybox) cannot be confirmed to have stayed on https, so it
		# is refused rather than trusted (review installer-release-2, F-3).
		wv="$(wget --version 2>/dev/null | sed -n 1p)"
		case "$wv" in
		"GNU Wget 1."*) ;;
		*) die "this wget is not GNU Wget 1.x (it says: ${wv:-nothing}), whose log install.sh checks for a redirect to http://; install curl ($(pkg_hint curl curl))" ;;
		esac
	else
		die "curl or wget is required: $(pkg_hint curl curl)"
	fi
	if [ "$goos" = darwin ] && ! command -v sha256sum >/dev/null 2>&1; then
		# macOS 15 ships sha256sum (GNU output); shasum (perl) is older.
		need shasum shasum shasum
		sha256() { shasum -a 256; }
	else
		need sha256sum coreutils coreutils
		sha256() { sha256sum; }
	fi
	need tar tar tar
	need gzip gzip gzip
	need od coreutils coreutils
	need dd coreutils coreutils
	need awk mawk gawk
	need grep grep grep
	need sed sed sed
	need head coreutils coreutils

	if [ "$goos" = darwin ]; then
		# lem install refuses a user with no GUI login session, where its
		# LaunchAgents would run (ADR-0008 §6.3); say so first. The exit
		# status only: the output of launchctl print is not API.
		launchctl print "gui/$(id -u)" >/dev/null 2>&1 ||
			die "no GUI login session for this user (launchctl print gui/$(id -u) failed). Lem on macOS runs while you are logged in to this Mac: log in at its screen (over SSH it works while you are also logged in there), or turn on automatic login"
	else
		# lem install refuses a machine without a systemd user manager (ADR-0005
		# §6.3); say so before anything is downloaded or written.
		command -v systemctl >/dev/null 2>&1 || die "systemd is required: Lem runs under systemd --user (systemctl not found)"
		st="$(systemctl --user is-system-running 2>/dev/null)"
		case "$st" in
		'' | offline | unknown)
			die "no systemd user manager answers (systemctl --user is-system-running: ${st:-nothing}). Lem needs systemd --user: log in through a normal session (on WSL2 enable systemd in /etc/wsl.conf)"
			;;
		esac
	fi

	openssl_ok=no
	openssl_why='openssl is not installed'
	if command -v openssl >/dev/null 2>&1; then
		ov="$(openssl version 2>/dev/null)"
		case "$ov" in
		"OpenSSL "[3-9].* | "OpenSSL "[1-9][0-9].*)
			if printf '' | openssl dgst -blake2b512 -binary >/dev/null 2>&1; then
				openssl_ok=yes
			else
				openssl_why="OpenSSL cannot compute BLAKE2b-512 here (FIPS mode has no BLAKE2b): $ov"
			fi
			;;
		*) openssl_why="OpenSSL 3.0 or later is required, this is: $ov" ;;
		esac
	fi
	if [ "$goos" = darwin ]; then
		# What macOS lacks, in one line (ADR-0008 §6.9): Lem's terminals need
		# tmux, and /usr/bin/openssl is LibreSSL, which cannot verify the
		# release (no BLAKE2b, no Ed25519 pkeyutl -rawin), so the verifier is
		# minisign unless an OpenSSL 3 or later is first on PATH.
		missing=''
		command -v tmux >/dev/null 2>&1 || missing='tmux'
		if [ "$openssl_ok" != yes ] && ! command -v minisign >/dev/null 2>&1; then
			missing="${missing:+$missing }minisign"
		fi
		[ -z "$missing" ] ||
			die "Lem on macOS needs $missing from Homebrew: brew install $missing (if Homebrew is installed but not on PATH: eval \"\$(/opt/homebrew/bin/brew shellenv)\"); the system openssl is LibreSSL, which cannot verify the release"
	fi
	verifier="${LEM_VERIFIER:-}"
	case "$verifier" in
	'')
		if [ "$openssl_ok" = yes ]; then
			verifier=openssl
		elif command -v minisign >/dev/null 2>&1; then
			verifier=minisign
		else
			die "$openssl_why, and minisign is not installed. Install OpenSSL 3 ($(pkg_hint openssl openssl)) or minisign"
		fi
		;;
	openssl) [ "$openssl_ok" = yes ] || die "$openssl_why" ;;
	minisign) command -v minisign >/dev/null 2>&1 || die "LEM_VERIFIER=minisign, but minisign is not installed" ;;
	*) die "LEM_VERIFIER must be openssl or minisign" ;;
	esac
	# base64 decoding without trusting anything from the download.
	if [ "$openssl_ok" = yes ]; then
		b64d() { openssl base64 -d -A; }
	else
		need base64 coreutils coreutils
		b64d() { base64 -d; }
	fi
	hex() { od -An -v -tx1 | tr -d ' \n'; }
	# bytes FILE SKIP COUNT prints COUNT bytes of FILE from offset SKIP.
	bytes() { dd if="$1" bs=1 skip="$2" count="$3" 2>/dev/null; }
	size() { wc -c <"$1" | tr -d ' '; }

	# ---- the pinned key ----------------------------------------------------
	# Decoded once, before anything is downloaded.
	key_hex="$(printf '%s' "$release_key" | b64d | hex)" || die "the pinned key does not decode"
	[ "${#key_hex}" = 84 ] || die "the pinned key is not a minisign Ed25519 public key"
	[ "${key_hex%"${key_hex#????}"}" = 4564 ] || die "the pinned key is not a minisign Ed25519 public key ('Ed')"
	key_id_hex="$(printf '%s' "$key_hex" | cut -c5-20)"
	# minisign prints key IDs as the little-endian 64-bit number.
	key_id_print="$(printf '%s' "$key_id_hex" | sed 's/../& /g' | awk '{for (i = NF; i > 0; i--) printf "%s", toupper($i)}')"

	# ---- 3. staging, under HOME (never /tmp, which may be noexec) ---------
	lib="$HOME/.local/lib/lem"
	# ~/.local and ~/.local/lib may be symlinks the user made (a dotfiles
	# checkout); the library itself never is (ADR-0005 implementation
	# notes, B2). made_* say which of the three this run created.
	[ ! -L "$lib" ] || die "$lib is a symlink; the installer never follows a symlink it did not make"
	for d in "$HOME/.local" "$HOME/.local/lib" "$lib"; do
		if [ ! -e "$d" ] && [ ! -L "$d" ]; then
			mkdir -- "$d" || die "cannot create $d"
			case "$d" in
			"$lib") made_lib=yes ;;
			"$HOME/.local/lib") made_locallib=yes ;;
			*) made_local=yes ;;
			esac
		fi
		[ -d "$d" ] || die "$d is not a directory"
	done
	[ -O "$lib" ] || die "$lib is not owned by you"
	rnd="$(dd if=/dev/urandom bs=12 count=1 2>/dev/null | hex)"
	[ "${#rnd}" = 24 ] || die "cannot read /dev/urandom"
	stage="$lib/.staging-$rnd"
	mkdir -m 700 -- "$stage" || {
		stage=''
		die "cannot create a staging directory in $lib"
	}
	# The marker first: it lists the directories this run made, so that
	# lem install can record them as the installer's (uninstall then
	# removes them when empty, and nothing else).
	{
		[ "$made_lib" = no ] || printf '%s\n' "$lib"
		[ "$made_locallib" = no ] || printf '%s\n' "$HOME/.local/lib"
		[ "$made_local" = no ] || printf '%s\n' "$HOME/.local"
	} >"$stage/.lem-staging" || die "cannot write $stage/.lem-staging"

	# ---- downloads -------------------------------------------------------
	if [ -n "${LEM_DOWNLOAD_URL:-}" ]; then
		case "$LEM_DOWNLOAD_URL" in
		https://?*) base="${LEM_DOWNLOAD_URL%/}" ;;
		*) die "LEM_DOWNLOAD_URL must be an https:// URL" ;;
		esac
	elif [ -n "$want_version" ]; then
		base="$releases/download/v$want_version"
	else
		base="$releases/latest/download"
	fi
	# fetch NAME MAX: download base/NAME into the staging directory.
	# Bounded while it downloads: the body goes through head -c MAX+1 (old
	# curls' --max-filesize does nothing without a Content-Length, and wget
	# has no bound), then more than MAX bytes is refused. https only: curl
	# refuses a redirect to anything else itself; wget's --https-only binds
	# only recursive downloads, so a redirect to http:// that wget followed
	# is found in its log and the download refused, before any of it is read.
	fetch() {
		rm -f -- "$stage/$1" "$stage/fetch.rc" "$stage/fetch.log"
		case "$fetcher" in
		curl)
			{
				curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL \
					--max-filesize "$2" "$base/$1" 2>"$stage/fetch.log"
				echo "$?" >"$stage/fetch.rc"
			} | head -c "$(($2 + 1))" >"$stage/$1"
			;;
		wget)
			{
				wget --https-only --max-redirect=5 -O - "$base/$1" 2>"$stage/fetch.log"
				echo "$?" >"$stage/fetch.rc"
			} | head -c "$(($2 + 1))" >"$stage/$1"
			;;
		esac
		[ -f "$stage/$1" ] && [ ! -L "$stage/$1" ] || die "$1: not a file after download"
		[ "$(size "$stage/$1")" -le "$2" ] || die "$1 is larger than $2 bytes: refusing it"
		if [ "$fetcher" = wget ] && grep -Eiq '^[[:space:]]*Location:[[:space:]]*http:' "$stage/fetch.log"; then
			die "$base/$1 redirected to plain http://: refusing it"
		fi
		[ "$(cat "$stage/fetch.rc" 2>/dev/null)" = 0 ] || die "could not download $base/$1"
	}
	say "fetching the release manifest from $base"
	fetch lem-release.txt 16384
	fetch lem-release.txt.minisig 4096
	m="$stage/lem-release.txt"
	s="$stage/lem-release.txt.minisig"

	# ---- verify the manifest (nothing in it is read before this passes) --
	[ "$(wc -l <"$s" | tr -d ' ')" = 4 ] || die "the signature file is not four lines"
	[ "$(tr -d '\n' <"$s" | wc -c | tr -d ' ')" -eq "$(($(size "$s") - 4))" ] || die "the signature file is malformed"
	l1="$(sed -n 1p "$s")"
	l2="$(sed -n 2p "$s")"
	l3="$(sed -n 3p "$s")"
	l4="$(sed -n 4p "$s")"
	case "$l1" in "untrusted comment: "*) ;; *) die "the signature file is malformed (line 1)" ;; esac
	case "$l3" in "trusted comment: "*) ;; *) die "the signature file is malformed (line 3)" ;; esac
	tc="${l3#trusted comment: }"
	printf '%s' "$l2" | grep -Eqx '[A-Za-z0-9+/]{99}=' || die "the signature is malformed"
	printf '%s' "$l4" | grep -Eqx '[A-Za-z0-9+/]{86}==' || die "the global signature is malformed"
	printf '%s' "$l2" | b64d >"$stage/sig.raw" || die "the signature does not decode"
	[ "$(size "$stage/sig.raw")" = 74 ] || die "the signature is not a minisign Ed25519 signature"
	sig_alg="$(bytes "$stage/sig.raw" 0 2 | hex)"
	sig_id="$(bytes "$stage/sig.raw" 2 8 | hex)"
	case "$sig_alg" in
	4544) ;; # "ED": Ed25519 over BLAKE2b-512 of the file
	4564) die "the signature uses the legacy algorithm (Ed, over the raw file); Lem releases are signed prehashed (ED)" ;;
	*) die "the signature uses an unknown algorithm" ;;
	esac
	[ "$sig_id" = "$key_id_hex" ] || die "the manifest is signed by another key, not the pinned key $key_id_print"

	case "$verifier" in
	openssl)
		# The pinned key as DER SubjectPublicKeyInfo: 302a300506032b6570032100 || key.
		printf '\060\052\060\005\006\003\053\145\160\003\041\000' >"$stage/key.der"
		printf '%s' "$release_key" | b64d >"$stage/pub.bin"
		bytes "$stage/pub.bin" 10 32 >>"$stage/key.der"
		openssl pkey -pubin -inform DER -in "$stage/key.der" -out "$stage/key.pem" 2>/dev/null ||
			die "OpenSSL does not accept the pinned key as Ed25519"
		bytes "$stage/sig.raw" 10 64 >"$stage/sig.bin"
		openssl dgst -blake2b512 -binary -out "$stage/digest" "$m" ||
			die "OpenSSL cannot compute BLAKE2b-512 (FIPS mode?)"
		# pkeyutl's verdict: exit status 0 AND exactly its success line
		# (ADR-0005 §6.2: the exit status of -verify alone is not relied on).
		verified() {
			v_out="$(openssl pkeyutl -verify -pubin -inkey "$stage/key.pem" -rawin \
				-in "$1" -sigfile "$2" 2>/dev/null)"
			v_rc=$?
			[ "$v_rc" = 0 ] && [ "$v_out" = "Signature Verified Successfully" ]
		}
		verified "$stage/digest" "$stage/sig.bin" ||
			die "the manifest's signature does not verify with the pinned key $key_id_print: refusing the download"
		# The global signature: over the signature and the trusted comment.
		cp -- "$stage/sig.bin" "$stage/gdata"
		printf '%s' "$tc" >>"$stage/gdata"
		printf '%s' "$l4" | b64d >"$stage/gsig.bin"
		[ "$(size "$stage/gsig.bin")" = 64 ] || die "the global signature is malformed"
		verified "$stage/gdata" "$stage/gsig.bin" ||
			die "the trusted comment's signature does not verify: refusing the download"
		;;
	minisign)
		minisign -q -V -P "$release_key" -m "$m" -x "$s" >/dev/null 2>&1 ||
			die "minisign: the manifest's signature does not verify with the pinned key $key_id_print: refusing the download"
		;;
	esac

	# ---- read the verified manifest ----------------------------------------
	version="$(sed -n '2s/^version //p' "$m")"
	date="$(sed -n '4s/^date //p' "$m")"
	printf '%s\n' "$version" |
		grep -Eqx '(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?' ||
		die "the manifest names no valid version"
	if [ -n "$want_version" ] && [ "$version" != "$want_version" ]; then
		die "the manifest is for version $version, not $want_version"
	fi
	say "verified release $version ($date), signed by key $key_id_print"
	tarball="lem_${version}_${goos}_${goarch}.tar.gz"
	no_build="no build for $goarch?"
	[ "$goos" = linux ] || no_build="release $version has no macOS build"
	line="$(awk -v n="$tarball" '$1 == "file" && $4 == n && NF == 4 {c++; l = $2 " " $3} END {if (c == 1) print l; else exit 1}' "$m")" ||
		die "the release has no single $tarball ($no_build)"
	want_sha="${line%% *}"
	want_size="${line#* }"
	printf '%s' "$want_sha" | grep -Eqx '[0-9a-f]{64}' || die "the manifest's hash for $tarball is malformed"
	printf '%s' "$want_size" | grep -Eqx '[1-9][0-9]{0,9}' || die "the manifest's size for $tarball is malformed"
	[ "$want_size" -le 134217728 ] || die "$tarball is larger than 128 MiB"

	# ---- the tarball: its size and hash before anything is extracted ------
	say "fetching $tarball"
	fetch "$tarball" "$want_size"
	[ "$(size "$stage/$tarball")" = "$want_size" ] || die "$tarball does not have the signed size: refusing it"
	got_sha="$(sha256 <"$stage/$tarball" | cut -c1-64)"
	[ "$got_sha" = "$want_sha" ] || die "$tarball does not have the signed SHA-256: refusing it"

	# ---- 4. extract only lem, and hand over ----------------------------------
	tar -x -z -f "$stage/$tarball" -C "$stage" lem || die "cannot extract lem from $tarball"
	[ -f "$stage/lem" ] && [ ! -L "$stage/lem" ] || die "$tarball holds no regular file lem"
	chmod 700 "$stage/lem" || die "cannot make lem executable"
	for n in key.der key.pem sig.bin gsig.bin gdata digest pub.bin sig.raw fetch.rc fetch.log; do
		rm -f -- "$stage/$n"
	done
	say "running $stage/lem install --release-dir $stage $*"
	# From here on the staging directory is lem install's: it removes it
	# when done, and any marked leftover on its next run.
	trap - INT TERM HUP
	# Under `curl … | sh` stdin is this script: lem install gets /dev/null
	# instead, and asks its questions (the enrollment consent) on the
	# controlling terminal, /dev/tty, when there is one (ADR-0005 §6.2).
	if [ -t 0 ]; then
		"$stage/lem" install --release-dir "$stage" "$@"
	else
		"$stage/lem" install --release-dir "$stage" "$@" </dev/null
	fi
	rc=$?
	case "$rc" in
	0) ;;
	3)
		# Installed; the machine is not enrolled yet (lem install's
		# exitEnrollPending). It printed the one command that finishes it.
		say "Lem is installed; one step is left, the command printed above."
		;;
	*)
		say "lem install failed (status $rc); what it printed says why."
		say "the verified release stays in $stage until the next lem install."
		;;
	esac
	exit "$rc"
}

{ main "$@"; }
