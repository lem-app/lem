# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tmux canary's fetch stage (scripts/tmux-canary.sh,
# .github/workflows/tmux-canary.yml): downloads the source of every tmux
# release from 3.2 on (GitHub's release list) and of master, and writes, for
# each, the commands its cmd-*.c marks CMD_READONLY (scripts/tmux-readonly.sh)
# to readonly.txt, with the newest release on a "latest" line. Output only,
# no image is kept:
#
#   docker buildx build --builder lem --build-arg STAMP="$(date -u +%s)" \
#     --file docker/tmux-canary.Dockerfile --output type=local,dest=DIR .
#
# The network is used only here, while it builds; the comparison with the
# view guard's audit table (viewaudit.go, TestViewerAuditCanary) then runs
# with none. STAMP makes every run fetch again instead of reusing a cached
# answer. A release whose tarball cannot be fetched fails the build. The
# optional github_token secret (CI's token) only lifts the API's rate limit
# for the release list; it is mounted for that one step and kept in no
# layer.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS fetch
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates curl jq >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY scripts/tmux-readonly.sh /usr/local/bin/tmux-readonly.sh
ARG STAMP=
RUN --mount=type=secret,id=github_token set -eu; echo "fetch $STAMP"; mkdir /out /w; cd /w; \
    auth=; if [ -s /run/secrets/github_token ]; then auth="Authorization: Bearer $(cat /run/secrets/github_token)"; fi; \
    curl -fsSL ${auth:+-H "$auth"} -o releases.json 'https://api.github.com/repos/tmux/tmux/releases?per_page=100'; \
    jq -r '.[] | select(.draft == false and .prerelease == false) | .tag_name' releases.json > tags; \
    latest="$(jq -r '[.[] | select(.draft == false and .prerelease == false)][0].tag_name' releases.json)"; \
    test -n "$latest"; echo "latest $latest" > /out/readonly.txt; \
    for v in $(cat tags); do \
      case "$v" in *[!0-9a-z.]*) echo "odd tag $v" >&2; exit 1 ;; esac; \
      [ "$(printf '%s\n' 3.2 "$v" | sort -V | head -n1)" = 3.2 ] || continue; \
      curl -fsSL -o "t.tar.gz" "https://github.com/tmux/tmux/releases/download/$v/tmux-$v.tar.gz"; \
      mkdir "s-$v"; tar -xzf t.tar.gz -C "s-$v" --strip-components=1; \
      echo "release $v" >> /out/readonly.txt; \
      bash /usr/local/bin/tmux-readonly.sh "s-$v" | sed "s/^/$v /" >> /out/readonly.txt; \
    done; \
    curl -fsSL -o m.tar.gz https://codeload.github.com/tmux/tmux/tar.gz/refs/heads/master; \
    mkdir s-master; tar -xzf m.tar.gz -C s-master --strip-components=1; \
    bash /usr/local/bin/tmux-readonly.sh s-master | sed "s/^/master /" >> /out/readonly.txt; \
    cat /out/readonly.txt
FROM scratch
COPY --from=fetch /out/ /
