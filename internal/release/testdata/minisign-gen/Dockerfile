# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Generates internal/release/testdata/minisign/ with the real minisign:
# two TEST keys and signatures over manifest.txt. Nothing
# here is a production key. Regenerate deliberately, never to make a red
# test green. To re-sign with the committed keys (v0.1.4 did, for the
# grammar v2 manifest, and again for v3), copy test-{a,b}.{key,pub} beside gen.sh first and
# delete them after. The result is exported as files; no image is kept:
#
#   docker buildx build --builder lem --no-cache \
#     --output type=local,dest=internal/release/testdata/minisign \
#     internal/release/testdata/minisign-gen
#
# The network is used only while this builds (apk): the generator runs with none.
FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab AS gen
RUN apk add --no-cache minisign
COPY . /gen/
RUN sh /gen/gen.sh /out

FROM scratch
COPY --from=gen /out/ /
