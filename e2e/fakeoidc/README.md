# Fake OIDC provider (tests only)

A minimal OpenID Provider for the end-to-end harness: discovery, JWKS (ES256),
an authorization endpoint that signs in a configured user without a password
(by `login_hint`, the only user, or a chooser page with one button per user,
`button[data-sub=…]`), and a token endpoint that checks the client secret, the
redirect URI, single-use codes and PKCE S256. It is the same code the Go tests
run in process (`internal/cp/oidctest`); the binary is
`internal/cp/oidctest/fakeoidc`.

**Never point a real deployment at it**: anyone who can reach it signs in as
any configured user.

With `FAKE_KIND=github` the same binary is a fake GitHub for a GitHub App
(ADR-0007): `/login/oauth/authorize` (by `login`, or a chooser with
`button[data-sub=<login>]`; PKCE S256 required), `/login/oauth/access_token`
(client secret, redirect URI, single-use codes, the PKCE verifier), and under
`/api` the calls the control plane makes: `GET /user`, `GET /user/emails` and
`DELETE /applications/{client_id}/token`. `FAKE_OIDC_USERS` then holds GitHub
accounts: `[{"id":1001,"login":"alice-gh","name":"Alice","emails":[{"email":"alice@lem.test","primary":true,"verified":true}]}]`.
A control plane reaches it through a `github` issuer whose issuer URL is the
fake's own, with its three endpoints configured.

The harness runs it from `e2e/compose.yaml`: service `idp` at `https://idp.lem.test`, and the same
image with `FAKE_KIND=github` as service `github` at `https://github.lem.test`, both behind the
edge (`e2e/config/nginx.conf.template`), with the issuers in `e2e/config/control*.json`. What it
takes:

- build: target `fakeoidc` of `e2e/images/Dockerfile` (`e2e/fakeoidc/Dockerfile` builds it alone;
  context: repo root);
- environment: `FAKE_OIDC_ISSUER` (e.g. `https://idp.lem.test`, the URL nginx
  serves it at; it speaks plain HTTP on `FAKE_OIDC_LISTEN`, default `:8090`),
  `FAKE_OIDC_CLIENT_ID`, `FAKE_OIDC_CLIENT_SECRET`, and `FAKE_OIDC_USERS`, a JSON
  array such as
  `[{"sub":"alice","email":"alice@lem.test","email_verified":true,"name":"Alice"}]`;
- nginx: a TLS server block for the issuer host proxying to it, and a dnsmasq
  entry for the name;
- control plane: an issuer entry in its `LEM_CONFIG` with the same issuer URL,
  client ID and secret, and `SSL_CERT_FILE=/certs/ca.crt` so it trusts the
  harness CA when it fetches discovery, keys and tokens.
