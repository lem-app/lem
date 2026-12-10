# ADR-0010: Sharing between Lem users

- **Status:** Accepted 2026-12-04, with the owner's decisions in §14. **Built (amended
  2026-12-10):** phase 1, sharing a terminal, shipped in 0.1.7 (2026-12-06), without what §17
  item 16 lists as not built in phase 1 (blocking among them); phase 1b, sharing an app
  ([ADR-0013](0013-sharing-apps.md)), shipped in 0.1.9 (2026-12-07). Phases 2 and 3 are not built.
  The phase plan is §11; the build order shared with publishing is ADR-0011 §20.
  *Amended 2026-12-08 ([ADR-0011](0011-publishing-apps.md) withdrawn):* publishing is not planned.
  Every passage below about publications, visitors, the visitor permit, the grantee kinds `link`,
  `people` and `public`, `lemhosted.app` or the seam with ADR-0011 describes the withdrawn design
  and carries a dated mark where it stands; grants have `user` grantees only. What ADR-0011 built
  for sharing stays in force: its limits table's sharing and "Both" rows and the entitlements
  lookup (§10.1, §10.3), and the report categories, abuse mailbox, retention and legal hold of
  §12.2-§12.5. Sharing's build order is §11 here, with ADR-0011 §20's steps 1-4.
  *Amended 2026-12-09:* the hosted frames domain is `lemhosted.app`; `lemhost.app` is retired and
  kept registered. Dated decisions below keep the name they were made with and carry a note;
  present-tense statements naming the frames' domain are corrected in place.
- **Date:** 2026-12-04
- **Deciders:** project owner
- **Number:** ADR-0009 is taken by the post-quantum draft (PR #169); the publishing half is
  [ADR-0011](0011-publishing-apps.md), accepted with this one. This ADR owns the grant model, the
  permit family, the audit vocabulary and block and report, which both use; ADR-0011 owns the
  limits table and the entitlements lookup, which both use. *(Withdrawn 2026-12-08 with ADR-0011:
  there is no publishing half; ADR-0011's limits table and entitlements lookup stay in force for
  sharing.)*
- **Scope:** user A, signed in to Lem, gives user B, also a Lem user, access to one of A's
  **terminals**, **apps** or (later) **machines**. Publishing an app to people who are not signed
  in to Lem (the public edge, domains, TLS, abuse at the edge) is ADR-0011; §12 states the seam.
  *(Withdrawn 2026-12-08 with ADR-0011: publishing is not planned and Lem has no public edge.)*
- **Depends on:** PLAN decision 8 (sharing post-alpha, enabled from the dashboard); ADR-0002 §4
  (users, tenants), §8 (permits), §10 (lease and revocation), §12 (threats), §14 (the sharing
  seam); ADR-0003 §3 (labels carry the viewing user), §7 (residuals), §8.2 (the second registrable
  domain); ADR-0004 §3.1, §4.1, §6.3, §6.4 (admission and the sharing note), §9; ADR-0006 §3.6
  (relay quota is the connecting user's); ADR-0007 §3.3 (re-authentication), §3.4 (notices); the
  approved v0.1.5 "direct only" design.
- **Amends:** §13 lists every place this reverses or extends an earlier decision; each carries a
  dated amendment note pointing here.

**Terms** (the same in ADR-0011, the dashboard and the docs):

| Term | Who can open it | Where |
|---|---|---|
| **Your own apps** (and terminals) | Only you, signed in to Lem | Your dashboard on `app.lem.gg` |
| **Shared apps** (and shared terminals) | Named Lem users you shared with, signed in to Lem (this ADR) | Their own dashboard on `app.lem.gg`, under **Shared with me** |
| ~~**Publications**, "published apps"~~ | ~~People without a Lem account: anyone with the link, named people who sign in with Google or GitHub but have no Lem account, or the public (ADR-0011)~~ (withdrawn 2026-12-08 with ADR-0011) | ~~`<name>.lemhosted.app`, or the owner's own domain~~ |

A **share** and a **publication** are both **grants** (§5.1). Two domains, both owned, both `.app`
(on the HSTS preload list as a whole):
*(Amended 2026-12-08, ADR-0011 withdrawn: there are no publications; a share is the only grant.)*

- **`lemhost.app`** holds the **frames** of your own and shared apps: ADR-0003 §8.2's second
  registrable domain. Frames move to it from `*.u.lem.gg` before app sharing ships (§7.4). Users
  never see this name.
  *Amended 2026-12-09:* the frames moved there on 2026-12-07 and on to `lemhosted.app` on
  2026-12-09. `lemhost.app` is retired: it serves nothing and stays registered, because browsers
  still hold data for its origins (ADR-0003 §8.2).
- **`lemhosted.app`** (registered 2026-12-04) holds **publications only** (ADR-0011 §7.1).
  *Amended 2026-12-08 (ADR-0011 withdrawn):* there are no publications.
  *Amended 2026-12-09:* `lemhosted.app` holds the **frames** of your own and shared apps, and own
  tabs ([ADR-0014](0014-resources-in-their-own-tab.md)), in `lemhost.app`'s place. Users never
  see this name.

Evidence marks:

- **[V path:line]** or **[V path]**: read in this tree at `3485b20`.
- **[P n]**: a primary source in Appendix A, read 2026-12-04.
- **[A]**: assumed, not verified. Every [A] that matters is a task in §11 or a test in §10.

## 1. Context

**What Lem is today.** A user enrolls machines. The engine on each machine owns terminals (tmux
sessions running the user's login shell) and apps (a loopback HTTP port). The control plane (CP)
signs in users by OIDC, keeps an inventory cache, and signs 60-second permits that name one
machine, one resource and one action. The browser connects to the engine over WebRTC; the
engine verifies the permit and is the final authority (ADR-0002 §8.3). Every check assumes that
the actor is the owner:

- the CP's only authorizer is `authz.Owner` [V `internal/cp/authz/authz.go`];
- the engine admits a stream only if `Principal == Verifier.Owner()` [V
  `internal/engine/host/router.go:113`];
- tenants are personal and memberships have the one role `owner` [V
  `internal/cp/store/migrations.go:66-80`].

**What earlier ADRs already fixed for sharing.**

- PLAN decision 8: sharing is post-alpha and enabled from the dashboard.
- ADR-0002 §14: sharing needs non-owner principals, recipient-bound single-use invitations bound
  to an immutable user ID, step-up for shell-capable shares, per-share revocation, and "a decision
  on CP trust versus an owner-signed intent".
- ADR-0004 §6.4: "A shared `control` attachment is owner authority on that machine. The shell runs
  as the owner's UID and can reach the tmux and engine sockets." A read-only tmux client can still
  run `switch-client` bindings, so view mode needs the transport's `ViewOnly` plus a key table
  with no bindings.
- ADR-0003 §3: a resource's origin label already takes the **viewing** user as an input, so B's
  frame for A's app is a different origin from A's, with separate storage.
- ADR-0006 §3.6: the relay handle is the connecting user's, so "a guest spends the guest's own
  quota".
- The fork's transport already has `ViewOnly` (stdin, signals and EOF dropped) and documents that
  `tmux attach -r` implies `read-only,ignore-size` from tmux 3.2 [V
  `internal/engine/streamtype/shell.go:367-377`].

**The owner's request.** Share a machine, a terminal or an app with another Lem user; follow
standard practice; reuse well-credentialed tooling where it fits.

**The fact that shapes everything.** A terminal is a login shell as the owner's OS user. Anyone
who can type into it can read `~/.local/state/lem/identity.key` (0600, same user), talk to the
engine's local socket once the P5 local API exists (same local user is owner authority, PLAN
decision 9), attach to every
other tmux session on that server, read the owner's files, SSH keys and browser profiles, and
install persistence. **Interactive access to one terminal is interactive access to the owner's
account on that machine.** Per-terminal granularity for typing is therefore a scoping of the user
interface, not a security boundary. Every product studied that offers shell sharing says the same
or isolates with a separate OS user or container (§3).

## 2. Decision (summary)

1. **Model: per-resource grants, built small.** A grant is a Zanzibar-style tuple
   `resource#role@grantee` with an expiry [P1]. Lem implements it as one CP table, one engine
   state list and two short Go check functions. **No authorization library or service** (§4).
2. **Objects and roles.**

   | Object | Role (UI label) | Actions | Phase |
   |---|---|---|---|
   | Terminal | **Can view** | `terminal.view` | 1 |
   | Terminal | **Can type** | `terminal.view`, `terminal.attach` | 1 |
   | App | **Can use** | `app.open` | 1b (after frames move to `lemhost.app`, §7.4) |
   | Machine | **Can use this machine** | open any terminal or app, create terminals and apps | 3 |
   | ~~App (publication, ADR-0011)~~ | ~~**Visitor**~~ | ~~`app.visit`~~ | ~~ADR-0011 phase 1~~ (withdrawn 2026-12-08 with ADR-0011) |

   No role can rename, remove or replace a machine, change its settings, enroll, read the
   machine's notices or audit, see resources not shared with it, stop or delete the owner's
   resources, or **share onward** (no re-sharing, enforced by the engine).
3. **Identity.** The grantee is a Lem **user ID** (immutable; behind it `(iss, sub)`). Email
   is only how an invitation finds someone. An invitation is accepted by a signed-in user and
   becomes access only when **the owner confirms the identity that accepted it** (invite →
   accept → confirm, the Bitwarden organisation pattern [P30]). No handles.
4. **Enforcement: the engine holds the grants.** A grant is engine-owned state, like resource
   names and the v0.1.5 machine-owned settings. It is **added only by an owner operation permit**
   (`share.grant`) minted while the owner confirms. The CP mints a grantee's connection permit
   naming the grant (`grt`), and the engine admits a non-owner only if its own grant list has that
   grant, for that user, resource and action, unexpired. **The CP alone can take access away
   (`policy.revoke{grants}`), never give it.** This defends against bugs in the CP's
   connection-permit path and database tampering; it does not defend against a compromised CP,
   which can already act as the owner (§6). Publications use the same list, operation and
   revocation (§12). *(Withdrawn 2026-12-08 with ADR-0011: there are no publications.)*
5. **Terminal honesty.** "Can type" is labelled as what it is: *"Bob can run any command as you
   on this machine, read your files, and reach your other terminals there."* It needs
   re-authentication, has a 24-hour default expiry, and shows who is connected at all times.
   "Can view" is a real boundary, held by three independent layers (§7.2). A separate OS user or
   container per guest is the real boundary for typing; it is LATER, with ADR-0004's container
   provider.
6. **Presence and consent.** The engine reports who is attached to each terminal; the owner and
   every participant see it; the owner can disconnect a person or stop sharing in one click.
7. **Revocation.** Targeted, by grant: live connections close within seconds when healthy, and
   within the 300-second lease when the CP cannot reach the engine. The engine enforces a grant's
   expiry itself, in CP time, with no CP message.
8. **Expiry is mandatory.** No "forever" in phase 1. Invitations expire after 7 days.
9. **Abuse.** Invitations appear only inside Lem and through a link the owner sends; Lem sends no
   email in phase 1. No free-text message. Block and report. Per-account limits, in the one table
   of ADR-0011 §10.1 (§9).
10. **App sharing waits for app frames to move to `lemhost.app`** (ADR-0003 §8.2) and for that
    move's browser tests, because a shared app is content controlled by another person, running
    same-site with the grantee's dashboard until then (§7.4). Terminal sharing does not wait.

## 3. What comparable systems do

Mechanisms as documented by each vendor or read in source; "not documented" means the pages read
did not say.

**Remote access and terminal sharing**

| System | Mechanism | Lem takes | Lem avoids |
|---|---|---|---|
| Tailscale node sharing, grants, SSH [P13] | Share one machine with another tailnet; the shared node is quarantined (accepts, cannot initiate). Invite links are single-use or reusable, expire after 30 days, and are **redeemable by any account**. Grants carry opaque app capabilities that the endpoint enforces. SSH *check mode* re-authenticates at the IdP every 12 h by default. Revocation stops live SSH ("Access revoked") within seconds. Recording is output-only and fails open unless `enforceRecorder` | Per-resource share; capability decided centrally, enforced at the endpoint; check mode for typing; live revoke | Links any account can redeem; recording that fails open |
| Teleport [P14] | Join modes: observer (view, the default), peer (types "as if they were its owner"), moderator (watch, terminate). "User alice joined the session" is printed in the terminal. Moderated sessions; access requests time-boxed (≤ 14 days), no self-approval; locks terminate live connections; per-session MFA valid 5 min | Role vocabulary (view by default); join line in the terminal; just-in-time requests (phase 2); revocation that kills live sessions | `disconnect_expired_cert` off by default (sessions outlive credentials) |
| tmate, upterm [P29] | tmate: the session token is the credential, `ro-` token for read-only; public servers shut down July 2025. upterm: `--authorized-user github:name` allowlist, `--read-only`, host prompt before guest commands, fixed `--pty-size` | Identity allowlist before a shell; read-only as its own mode | Token alone grants a shell (both defaults) |
| VS Code Live Share, Remote Tunnels [P36] | Guest presents a signed JWT (identity plus session); the host validates it and may prompt. Host notified on every join, "Remove participant". Shared terminals read-only or read/write, read-only by default, only the host starts them. Tunnels: same account on both ends only | Host-side validation of a signed, identity-bearing claim; join notice; remove | Auto-sharing terminals and servers |
| GitHub Codespaces [P37] | Only the creator connects; port visibility private (default), org, public; private ports use 3-hour auth cookies; tightening the org policy applies at next start | Private by default; visibility as an owner choice per resource | Policy changes that do not cut live exposure |
| Coder [P38] | Workspace sharing to users or groups with roles `use` (SSH, apps, start/stop) and `admin`; neither deletes. App share levels owner, organisation, authenticated, public, capped by template. **Path-based apps are blocked for non-owners** to prevent XSS; shared apps need subdomains. Removal needs a workspace restart | Share levels as one ladder (user → link → public, §12); shared apps only on an isolated origin (§7.4) | Revocation that waits for a restart |
| Gitpod Classic (Ona) [P38] | "Share" makes a workspace usable by anybody with the URL and a Gitpod account, acting with the owner's git identity and secrets; stopping sharing "will not terminate active connections" | — | All of it |
| JetBrains Code With Me [P39] | Presets: read-only (default), edit files (no terminal), full access; guests may request terminal access; host accepts each join after matching verification codes; "Remove Guest" ends their session | Terminal as a separate, explicit capability; owner verifies who joins | — |
| ngrok, Cloudflare Access, Google IAP [P40] | Identity-aware proxy: OIDC sign-in, then a rule on email, domain or group; Access revokes tokens in 20–30 s but long-lived SSH/RDP close only at session end; origins must verify the signed assertion (`aud`), because forged unsigned headers bypass IAP | The endpoint verifies a signed, audience-bound assertion (Lem's permit) | Trusting identity headers; sessions outliving revocation |
| Chrome Remote Desktop, RustDesk, Guacamole [P41] | CRD support: one-time code, the sharer sees the helper's email and clicks Share, re-confirms every 30 min. RustDesk: `access-mode` view or full, per-capability toggles, accept prompt. Guacamole: share links usable by anyone, valid while the sharer is connected | Showing the grantee's identity at the moment of granting | Unattended permanent passwords; link-only access |
| ttyd, gotty, sshx [P42] | ttyd and gotty are read-only unless `-W`/`-w`; gotty's random URL is "a little bit casualer"; sshx puts the key in the URL fragment, and its read-only is enforced by the relay, not the host | Read-only as the default role | Read-only enforced anywhere but the machine |
| tmux, Zellij [P27, P28] | tmux `attach -r` = `-f read-only,ignore-size`; a read-only client still runs keys bound to `switch-client` and `detach-client` (defaults `(`, `)`, `L`), so a viewer can hop sessions; `window-size latest` is the default; `detach-client` kicks; `server-access` (3.3+) admits other OS users. Zellij: per-user cursors, read-only web tokens stored hashed | `-f read-only,ignore-size` **plus** input dropped before tmux and no key table (§7.2); `latest` sizing | Relying on tmux read-only alone |

**Sharing UX in collaboration products**

| System | Mechanism | Lem takes | Lem avoids |
|---|---|---|---|
| Google Drive [P33] | Viewer, Commenter, Editor (editors re-share unless turned off); optional expiry (within a year); visitor sharing binds to an email with an emailed PIN; block a user (no shares either way); spam acknowledged in Google's own notifications [P24] | Plain role names; expiry; block both ways | Re-sharing on by default; notifications that carry sharer text |
| Figma, Notion [P34] | Figma: can view, can edit; team invites "aren't tied to a specific Figma account"; request access with an owner badge. Notion: Full access, Can edit, Can comment, Can view; guests need an account | "Can …" labels; request access (phase 2) | Invites not bound to an account |
| GitHub [P31] | Collaborator invitations expire after 7 days; an email invitation is accepted only by an account with that **verified** email; 50 invitations a day per repository; blocking cancels invitations and collaborator status both ways, silently | 7-day invitations; verified-email binding; daily limits; silent block | — |
| Slack Connect [P32] | Invitations live 14 days, single use; the API refuses `email_does_not_match` and `accepter_email_not_verified`; admins may approve | Email-match refusal | — |
| 1Password, Bitwarden [P35, P30] | 1Password links default to 7 days, restricted to emails verified by a code. Bitwarden: invite → accept → **confirm**, the admin checks a fingerprint phrase before confirming (the confirm step is a key exchange) | **Owner confirmation of the accepting identity** before access exists | — |

**What the evidence settles for Lem.**

- **Bind to an account, and let the owner see whom.** Tailscale's any-account links and Figma's
  unbound team invites are the documented weak spot; GitHub and Slack bind to a verified email;
  Bitwarden and Code With Me make the owner confirm who joins (§5.3).
- **Enforce on the machine, cut live sessions.** Revocation that waits for a restart or the next
  session (Coder, Gitpod, Codespaces, Teleport's default) is the common failure (§6.5).
- **Read-only first, typing explicit and re-authenticated** (Teleport, Live Share, Code With Me,
  ttyd, Tailscale check mode) (§7).
- **Shared apps need an isolated origin** (Coder) (§7.4).
- **Remote-access sharing is a social-engineering target.** Storm-1811 talked victims into
  granting Quick Assist access and deployed ransomware [P26]. Lem's "Can type" copy says never to
  share because someone offered support (§7.1).

## 4. Tooling: adopt the model, build it small

| Candidate | Mechanism | Maturity, licence | Weight | Offline check on the engine | Fit |
|---|---|---|---|---|---|
| Zanzibar (paper) [P1] | Relation tuples `object#relation@user`, userset rewrites, zookies against the "new enemy" problem | Google production; a paper, not software | — | No: every check is an RPC | **Take the tuple model**, not the machinery |
| OpenFGA [P2] | Zanzibar-style server, DSL, conditions (CEL) | CNCF Incubating (2025-10-28); v1.23.0 (2026-11); Apache-2.0 | A server; embeddable in Go with a datastore; SQLite labelled beta in the README; large dependency tree, breaking library changes between minors | No | Replaces one SQL query on the CP; does nothing for the engine |
| SpiceDB [P3] | Most faithful Zanzibar; caveats; ZedTokens | v1.57.1; Apache-2.0; AuthZed-backed, not CNCF | Separate service; CockroachDB, Spanner, Postgres, MySQL; **no SQLite** | No | Second service, second database |
| Ory Keto [P4] | Zanzibar, Ory Permission Language | Apache-2.0; open-source edition "for prototypes or workloads without SLAs" | Server; Postgres/MySQL/CockroachDB | No | Poor |
| Permify [P5] | Zanzibar-style service | **AGPL-3.0**; acquired by FusionAuth; community edition quarterly | Server; Postgres only | No | Poor |
| Cedar / cedar-go [P6] | `permit`/`forbid` policies over principal, action, resource, context; design proved in Lean | CNCF Sandbox (2025-10); cedar-go v1.9.4, Apache-2.0; **no policy templates**, validator experimental | In-process Go library, no service | Yes, in process | Best "adopt a language" option if conditions appear; overkill for a role lookup |
| OPA / Rego [P7] | Datalog-derived policy over JSON | CNCF Graduated; Apache-2.0; creators and Styra staff joined Apple in Aug 2025, governance unchanged | Daemon, or embedded with a large footprint | Yes, with bundles | A second language for a table lookup |
| Casbin [P8] | PERM model file (ACL, RBAC with domains, ABAC); no ReBAC | Apache-2.0; ASF podling since 2026 | Go library; plain `Enforcer` not concurrency-safe | Yes | No gain over a table |
| Macaroons [P9] | Chained HMAC; holder adds caveats; third-party caveats with discharges | Paper (NDSS 2014) | Library | Only with the shared root secret | Attenuation by the holder is the opposite of "no re-sharing" |
| Biscuit [P9] | Ed25519 block chain, Datalog checks, offline attenuation, revocation IDs | Eclipse incubating; **biscuit-go supports spec v3.0 only**, no third-party blocks | Library | Yes | ADR-0002 §15 rejected it; nothing here needs holder delegation |
| UCAN [P12] | DID-based delegation chains | Spec 1.0; go-ucan small, revocation unimplemented | Library | Yes | Built for decentralised trust Lem does not have |
| RFC 9396 RAR [P11] | Typed `authorization_details` (`type`, `actions`, `locations`, `identifier`) | Standards Track (2023) | A shape, not software | — | **Take the discipline**: one typed resource and action, as `res`/`act` already are |
| GNAP RFC 9635 [P12] | New grant protocol, key-bound tokens | Standards Track (2024) | A protocol | — | Not needed |
| RFC 8693 token exchange [P10] | `sub` is the principal; `act` the actor; delegation versus impersonation | Standards Track (2020) | A vocabulary | — | **Take the rule**: the permit names the acting user and never impersonates the owner |
| SPIFFE/SPIRE [P12] | Workload identities (SVIDs) with attestation | SPIRE CNCF Graduated | Servers, per-node daemons, plugins | — | Machines already have Ed25519 identities; users are not workloads |

**Recommendation.**

- **Adopt from Zanzibar** the tuple shape (`object#relation@user`) and, in phase 3, one inheritance
  rule (a machine grant implies the same role on that machine's terminals and apps, Zanzibar's
  `tuple_to_userset`) [P1]. Do not adopt its consistency machinery (zookies): SQLite serialises
  writes, and the "new enemy" problem [P1 §2.2] is answered by revocation push plus short permits,
  with the engine as the last check (§6.3).
- **Adopt from RFC 8693** the delegation vocabulary: the permit's `sub` is the **acting** user,
  and a grantee's permit never impersonates the owner [P10 §1.1, §4.1]. The owner is implied by
  the machine (`aud`) and the tenant (`ten`), which the engine pins at enrollment.
- **Adopt from RFC 9396** the discipline of a typed, closed resource-and-action pair; Lem's
  `res`/`act` already is one [P11].
- **Build:** a CP `shares` table and check (about 300 lines with tests [A]), an engine grant list
  and admission rule (about 200 lines [A]). Both are smaller than any adapter to a library.
- **Do not adopt** OpenFGA, SpiceDB, Keto or Permify (an online check service with its own store;
  the engine cannot call it; only OpenFGA embeds on SQLite, to replace one SQL query), Cedar
  (cedar-go is a good in-process library, but per-resource sharing in Cedar is written with
  templates, which cedar-go lacks; the check here has no conditions to express), OPA (a second
  language for a table lookup), Casbin (the same, and no ReBAC), Biscuit or Macaroons (holder-side
  attenuation and offline delegation are what Lem does *not* want: no re-sharing; ADR-0002 §15
  already rejected Biscuit; biscuit-go implements only spec v3.0), UCAN (DID-based, small
  ecosystem), GNAP (a new protocol for a problem Lem does not have) [P2–P9, P12].
- **Revisit** cedar-go if grants gain conditions (time windows, networks, organisation rules), and
  embedded OpenFGA if relationships become a real graph (teams, nested groups). In either case the
  engine still checks only its own grant list and the signed permit.

## 5. The model

### 5.1 Grant

```
Grant {
  id          shr_<ULID>         chosen by the CP, immutable; shares and publications alike
  machine     m_…                the machine that holds it
  resource    trm_… | app_… | m_…   one exact ID; never a prefix, a name or a wildcard
  grantee     user:<user id>     a share (this ADR)
            | link | people | public   a publication (ADR-0011); valid only on an app_ resource
  role        terminal.viewer | terminal.typist | app.user | machine.user   (user grantees)
            | app.visitor                                               (the other three)
  not_after   CP time            always required; at most 90 days after the operation that
                                 set it (a renewal sets it again)
  created_by  the owner's user ID, and the operation that created it
  display     grantee's name and verified email at grant time (display only, ≤ 128 bytes);
              absent on a publication
  publication present exactly when the grantee is link, people or public: hosts, people,
              gen, hide_address, limits (ADR-0011 §8.2)
}
```

*Amended 2026-12-08 (ADR-0011 withdrawn):* the grantee kinds `link`, `people` and `public`, the role
`app.visitor` and the `publication` block are not planned. A grant's grantee is `user:` only, as
the wire already has it (`share_grantee`'s `kind` is the constant `"user"`).

- **Grantee kinds and resources.** `user:` applies to terminals and apps (machines in phase 3).
  `link`, `people` and `public` apply to apps only; the engine refuses them on a terminal or a
  machine (S-05, ADR-0011 P-02). An email invitation is **not** a grantee: it is a CP-only state
  before a `user:` grant exists (§5.2), and nothing reaches the engine until the owner confirms.
  *(Withdrawn 2026-12-08 with ADR-0011: there are no `link`, `people` or `public` grantees.)*
- **By ID, never by name.** Terminal and app names are unique per machine and reusable (ADR-0004
  §3.1). A terminal stopped and recreated under the same name is a new resource with no grants.
- **A grant dies with its resource.** When the engine deletes a resource row, it deletes the
  resource's grants in the same write.
- **Roles map to actions in code** (a constant table, as `authz.actions` is today). No custom
  roles.

### 5.2 Lifecycle on the CP

```
invited ──accept──► accepted ──owner confirms──► active ──► revoked | left | expired | ended
   │                   │
   ├─decline─► declined└─owner declines─► declined
   ├─owner cancels─► cancelled
   └─7 days─► invite_expired
```

- `invited`: the CP holds an invitation: resource, role, proposed expiry, and either a **bound
  email** or nothing (link only), plus a single-use link token (32 random bytes, stored hashed,
  like the session cookie).
- `accepted`: a signed-in user accepted. The invitation is now bound to that **user ID**, and the
  link is spent. Nothing is granted.
- `active`: the owner confirmed and the engine acknowledged `share.grant`. Only now does the CP
  mint permits for the grantee.
- `ended`: the resource or machine is gone, or the machine was replaced (§8.4).
- A **publication** has no invitation: the owner creates it directly, with re-authentication, and
  it is `active` once the engine acknowledges `share.grant` (ADR-0011 §8.2). It ends as `revoked`
  (unpublished), `expired`, `ended` or `taken_down` (ADR-0011 §12.2). *(Withdrawn 2026-12-08 with
  ADR-0011: there are no publications.)*

### 5.3 Who the grantee is

- **Grantee = Lem user ID.** That is `(iss, sub)` underneath (ADR-0002 §4, ADR-0007 §3.1; OIDC
  Core §5.7: email "MUST NOT be used as unique identifiers" [P17]; ASVS 10.3.3 [P19]). Email
  is never an identifier: a re-registered domain recreates ex-employees' Google sign-ins [P18];
  Google warns its email claim "may not be unique to this account and could
  change over time" [P15]; an Entra tenant controls its own `email` claim (nOAuth) [P16]; GitHub
  keeps an address verified after its owner loses the mailbox (ADR-0007 §3.1).
- **Email-bound invitation.** The owner types an address. The invitation is shown in Lem to a
  user whose **verified** email at an **email-trusted issuer** (ADR-0007 §3.1:
  `email_verified_trusted` and the claim verified) equals it, compared case-insensitively with no
  provider-specific folding. It may also be opened by its link, with the same check at
  acceptance; a mismatch is refused with "This invitation is for another address".
- **Visitors are the one exception.** A "specific people" publication (ADR-0011 §6.4) matches
  visitors by verified email, because a visitor has no Lem user ID. It applies the same
  email-trusted-issuer rule as above, and it can only ever reach one app's HTTP (`app.visit`).
  *(Withdrawn 2026-12-08 with ADR-0011: there are no visitors, so there is no exception; the
  grantee is always a Lem user ID.)*
- **Link-only invitation.** For people whose provider asserts no verified email (Microsoft personal
  accounts, ADR-0007 §3.1): the link can be accepted by **any** signed-in user, once. The owner's
  confirmation is what binds it.
- **Owner confirmation** is the control that makes forwarding and email pitfalls harmless. The
  confirm screen shows the accepting account as the CP knows it: display name, verified email (or
  "no verified email"), provider, and how long the account has been on Lem. The owner grants to that account or declines.
- **No enumeration.** Creating an invitation never says whether an address has a Lem account.
- **Not a sign-up bypass.** An invitation does not admit anyone past the sign-up gate (ADR-0006
  R-2). On a closed deployment the accept page says to ask the operator.
- **No handles.** A Lem-wide username would be a new namespace to police (squatting,
  impersonation) for little gain over email plus confirmation.

### 5.4 Tenants

**Unchanged.** Tenants stay personal; a grant crosses tenants (resource in A's, grantee B). No
multi-member tenant, no organisation, no new membership role. Organisations stay ADR-0002 §14
LATER. A grantee's permit carries `ten` = the **machine's** tenant, so ADR-0002 §8.3's binding
check (`ten` is the owner's tenant) is unchanged; `sub` names the acting user.

## 6. Enforcement

### 6.1 Where grants live

| | Holds | Role |
|---|---|---|
| CP `shares` table | Invitations, their state, bound user, the confirmed grant's mirror, history; ~~every publication's mirror too, with its side tables (ADR-0011 §14)~~ (withdrawn 2026-12-08 with ADR-0011) | Workflow, display, the decision to mint a permit |
| Engine state (ADR-0004 §8) | Active grants: `id, resource, grantee, role, not_after, display, publication, op_id` (`publication` withdrawn 2026-12-08 with ADR-0011) | **The authority** |
| Inventory (`inventory.snapshot`) | The engine's grants and who is attached to each terminal | Mirror back to the CP |

**Why the engine holds them, honestly.**

- **What it defends:** the CP's new multi-user authorization code is the most likely place for a
  bug (broken access control is OWASP's first risk [P20]); a row written to the database by any
  means short of running CP code (an injection, a wrong restore, a manual SQL fix: ADR-0002 §12
  "DB write access = CP compromise" no longer holds for granting access); a confused-deputy mix-up
  of user IDs when minting [P23]; and a grant the CP forgot to remove, because the engine expires
  grants itself.
- **What it does not defend:** a compromised CP or permit key plus the control channel. That
  attacker can already mint owner permits and type into the owner's shell (ADR-0002 §12), and can
  also mint `share.grant`. **Sharing does not widen what a compromised CP can do.**
- **Upgrade path, not built:** ADR-0002 §14's owner-signed grants: a key the owner registers on
  the machine locally signs each `share.grant`, so even a compromised CP cannot add a grantee. The
  confirm step (§5.2) is already the moment the owner is present to sign, so the flow does not
  change when this lands.
- **Cost:** sharing needs an engine release; a grant can be confirmed only while the machine is
  online (the CP never stores an owner's confirmation to replay later, which would let a database
  row grant access again). Sharing an offline machine grants nothing usable anyway.

### 6.2 Wire and protocol changes

**One permit family.** Every connection permit names one resource and one action, is bound to
the browser's DTLS certificate (`cnf`) and follows ADR-0002 §8.1's claim rules. Non-owners get
one of two shapes, and both name the grant that admits them (`grt`):

| Claim | Owner permit (today) | **Guest permit** (a Lem user on a share) | **Visitor permit** (a publication, ADR-0011 §8.1) |
|---|---|---|---|
| Header `typ` | `lem-conn+jwt` | `lem-conn+jwt` | `lem-visit+jwt`, so no engine that predates it can read it as an owner's |
| `iss, aud, jti, cid, iat, nbf, exp, pev, mkv, trn, res, act, cnf, pv` | yes | yes, same rules | yes, same rules |
| `sub, ten, sid` | the owner's | `sub`, `sid`: the **grantee's**; `ten`: the **machine's** tenant (§5.4) | absent: a visitor is not a principal of any tenant |
| `grt` | forbidden | required | required |
| `act` | `terminal.attach`, `app.open` | an action of the grant's role: `terminal.view`, `terminal.attach`, `app.open` | exactly `app.visit` |
| `who, gen, vid, eml` | absent | absent | `who` (`link`, `people`, `public`), `gen`, `vid` required; `eml` for `people` only |
| `pv` | the current number | the next free number (below) | `1`: the first version of its own `typ` |

*Amended 2026-12-08 (ADR-0011 withdrawn):* the visitor permit column is not planned; non-owners get
the guest permit only. "One permit family" is the owner and guest permits.

- **The guest permit** is the owner's connection permit plus `grt`, which is **required when `sub`
  is not the owner and forbidden when it is**, and the new action `terminal.view`. The CP mints
  the new `pv` only for grantees and only to an engine that negotiated sharing's protocol version
  (below); owner permits keep the number they have.
- **`pv` numbering.** ADR-0009 (draft PR #169) adds its own claim (`hpk`) to connection permits.
  Whichever of the two lands second takes the next number, and each number keeps every claim of
  the one before: `grt` arrives as `pv: 2` if sharing lands first, `pv: 3` otherwise. If `hpk` is
  adopted, it applies to visitor permits the same way, from their first version after it.
  *(Visitor permits withdrawn 2026-12-08 with ADR-0011.)*

```json
{"iss":"https://app.lem.gg","aud":"lem:machine:m_01J…","sub":"u_BOB…","ten":"t_ALICE…",
 "sid":"…","jti":"…","cid":"…","iat":…,"nbf":…,"exp":…,"pev":4,"mkv":1,"trn":"auto",
 "res":"trm_01J…","act":"terminal.view","grt":"shr_01J…",
 "cnf":{"x5t#S256":"…"},"pv":2}
```

**Operation `share.grant`** (operation permit, ADR-0002 §8.2, `act: "share.grant"`, `res` = the
resource ID). The request document: `{key, grant_id, resource, grantee: {kind, sub?}, role,
not_after, display?, publication?}`. Minted only on an owner's request with a fresh
re-authentication (ADR-0007 §3.3): the confirm step for a share, publish and every change for a
publication. The same `grant_id` with the same grantee kind (and `sub`), resource and role
**updates** it: a new `not_after` (renew or shorten) and, for a publication, new `people`, `hosts`,
`hide_address` or `gen`; the engine closes at once every connection the new values no longer
admit. Any other change is a new grant. It is the only operation that adds or widens access.
*(Amended 2026-12-08, ADR-0011 withdrawn: there is no `publication?` member and no publish step;
`share.grant` serves shares only.)*

**`policy.revoke` gains `grants`** (array of `shr_` IDs, 0..1000). The engine deletes them,
persists a tombstone for 180 s of CP time (as for `permit_ids`, ADR-0002 §10), and closes every
connection admitted under them. Stop sharing, leave, block, unpublish and takedown all use it.
*(Unpublish withdrawn 2026-12-08 with ADR-0011.)*

**`inventory.snapshot`** gains `grants` (0..256: `id, resource, grantee, role, not_after`, and for
a publication its `hosts` and `gen`) and, on terminal items, `attached_by` (0..16: `{sub, mode:
"control" | "view"}`), replacing nothing: `attached` stays.

**Protocol version, not a capability.** `hello` and its `capabilities` enum are frozen at v1
(`docs/protocol/messages.md`, "A change is a new version"), so sharing is not a new `has` value.
The engine lists the next free `proto` version in `hello.proto`; that version defines
`share.grant`, `policy.revoke.grants`, the inventory members above and `terminal.view`. The CP
offers sharing, and sends any of these, only on a control session that negotiated it. Publishing
takes the version after it (ADR-0011 §8.3). *(Withdrawn 2026-12-08 with ADR-0011: no publishing
version is planned, and no `hosts` or `gen` in the inventory.)*

### 6.3 Engine checks

ADR-0002 §8.3 items 1–8 are unchanged. Item 9 and ADR-0004 §6.3 step 2 become:

9. Admission. If `sub` is the owner (`Principal == Owner()`), as today, and `grt` must be
   absent. Otherwise all of:
   1. `grt` is present and names a grant in the engine's list (not a tombstone);
   2. the grant's `sub` equals the permit's `sub`;
   3. the grant's `resource` equals `res` (phase 3: or is this machine, for a `machine.user`);
   4. `act` is in the grant's role's actions;
   5. `now_cp < not_after` (ADR-0002 §7.3 CP time).

   A visitor permit (`lem-visit+jwt`) takes the same steps 1, 3, 4 and 5 against a grant whose
   grantee is `link`, `people` or `public`, and ADR-0011 §8.2's publication checks in place of
   step 2. Any failure is the uniform `not_found` / `rejected`, with the reason in the audit code
   only. *(The visitor permit's path is withdrawn 2026-12-08 with ADR-0011.)*

- **Every SYN re-checks** the grant, not only the permit at `connection.request`. A revoked or
  expired grant ends the connection's streams and the connection (`Lease.Done()`).
- **Expiry timer:** the engine closes a grantee's connections at the grant's `not_after` without
  waiting for the CP.
- **Operations:** `share.grant` is admitted only for the owner principal. Every other operation
  kind remains owner-only in phases 1 and 2. A `share.grant` naming the owner as grantee, a
  resource that does not exist, or a `link`, `people` or `public` grantee on anything but an app
  is refused. *(Amended 2026-12-08, ADR-0011 withdrawn: any grantee kind but `user` is refused.)*
- **SYN mode** must match the action: `terminal.view` admits only `mode: "view"`;
  `terminal.attach` admits `"control"` or `"view"`.

### 6.4 CP rules

- **Authorization generalises** from `authz.Owner` to `authz.Owner` plus `authz.Grantee`: a
  resource-level reference (`trm_`, `app_`) is allowed for its machine's owner, or for a user with
  an `active`, unexpired grant whose role includes the action. Machine-level actions (rename,
  remove, replace, enroll, operate, notices) stay owner-only. Unknown and forbidden stay one
  response and one timing class (N-25). This is ASVS 8.2.1 (deny by default), 8.2.2 (object-level
  checks against IDOR) and 8.3.3 (decide on the originating subject's permissions, not an
  intermediary's: the CP mints for B on B's grant, never on "A's machine is live") [P19, P21, P23].
- **Grantee routes.** `GET /v1/shared` lists what is shared with the user and invitations
  addressed to them; `POST /v1/connections` accepts a shared resource; nothing else of the owner's
  is readable. Every route keeps the `Lem-User` binding (ADR-0003 implementation notes): B's page
  acts as B only.
- **Leases.** ADR-0002 §10's `lease.extend` conditions gain: the grant is `active` and unexpired,
  the owner is active, and neither user has blocked the other.
- **Reconciliation on `hello`.** Before routing any `connection.request` to a machine, the CP
  compares the engine's reported grants with its own and sends `policy.revoke{grants}` for every
  engine grant that is not `active` on the CP; a CP-active grant the engine lacks becomes `ended`
  ("lost on the machine"). A restored or stale database therefore never resurrects access, and a
  revocation made while the machine was offline lands before anything else.
- **Transport.** A grantee's connection is "direct only" if either the owner's effective setting
  for that resource (v0.1.5's resource → machine → owner's account default) or the **grantee's**
  account default says so. The engine enforces the owner's side regardless of the permit, as
  v0.1.5 decides. Relay is metered to the grantee (ADR-0006 §3.6).

### 6.5 Revocation bounds

ASVS 8.3.2 asks that changes to authorization values apply immediately, with mitigations where
tokens prevent it [P19]; NIST SP 800-207 grants access per session and re-evaluates it
dynamically [P22]. Lem's 60-second permits plus targeted revocation of live connections meet both.

| Event | Mechanism | Bound |
|---|---|---|
| Owner stops sharing, grantee leaves, owner disconnects a person, block, report; ~~unpublish, takedown (ADR-0011)~~ (withdrawn 2026-12-08 with ADR-0011) | `policy.revoke{grants}` (stop, leave, block, unpublish, takedown) or `{permit_ids}` (disconnect only); CP stops minting and extending at once | Seconds (healthy) |
| ~~Publication narrowed: link rotated, a person removed, address hidden (ADR-0011)~~ (withdrawn 2026-12-08 with ADR-0011) | ~~`share.grant` update; the engine closes what the new values no longer admit~~ | ~~Seconds (healthy)~~ |
| Engine partitioned from the CP | No `lease.extend` | ≤ 300 s (ADR-0002 §10) |
| Grant expiry | Engine timer, CP time | At `not_after`, no CP needed |
| Machine offline at revocation | Reconciliation on `hello` before any routing | Before the first new connection |
| Owner or grantee disabled, grantee account deleted | `policy.revoke{grants}` for every affected grant | Seconds |
| Compromised CP | — | Unbounded (as today) |

### 6.6 Trust analysis

| If this is compromised | They can | They cannot | Controls |
|---|---|---|---|
| The CP (code, permit key plus channel) | Everything the owner can, as today, including `share.grant` | More than today: sharing adds no power | Audit; LATER owner-signed grants (§6.1) |
| The CP database only (write, no code) | Create or alter `shares` rows; deny service | **Grant access**: the engine has no such grant; resurrect a revoked grant (reconciliation) | §6.1, S-03, S-15 |
| A grantee's browser | Use the grantee's shares until revoked or expired: read a viewed screen; type, for "Can type" | Reach any other resource, the owner's dashboard or other users; re-share | Per-resource origin (ADR-0003); permit `cnf`; no re-share; expiry; presence |
| A grantee's account | The same, plus accept invitations addressed to the grantee, which since §18 (2026-12-06) gives the access the owner invited that address to | Activate an invitation by link (the owner confirms); see the owner's other resources | Confirm step (links); the bound address (§18); grantee re-authentication for "Can type" (below); presence; expiry |
| The owner's account | Share everything to an attacker's account: **persistence** that survives the owner's "sign out everywhere" | Do it unseen: notices on every session, the sharing list, engine-reported grants | Re-authentication to confirm; a notice per share (ADR-0007 §3.4 pattern); sign out everywhere offers to stop recent shares (§8.3); LATER engine-local `lem share list|revoke` |
| A malicious owner, against the grantee | Serve hostile terminal output (escape sequences, OSC 8 links, OSC 52 clipboard writes); serve a hostile app (§7.4); send unwanted invitations | Run code in the grantee's dashboard origin; reach the grantee's machines | xterm on its own origin (ADR-0003); OSC 52 off for shared terminals unless the grantee allows it (§7.3); frames on their own domain, `lemhosted.app` (§7.4); block, report, limits (§9) |
| A malicious "Can type" grantee, against the owner | Anything the owner's OS account can do on that machine | Reach the owner's other machines or dashboard (except by stealing secrets stored on that machine) | Honest consent copy; default 24 h; presence; LATER per-guest container |
| A malicious "Can view" grantee | Read what is on screen and in scrollback | Type, resize, switch session, detach others, run tmux commands | Three layers (§7.2) |

**Grantee re-authentication for "Can type"** (Tailscale SSH check mode [P13], Teleport per-session
MFA [P14]): a grantee's connection to a "Can type" terminal needs the grantee's session to have
completed a sign-in or step-up within 12 hours (ADR-0007 §3.3's mechanism). It stops a stolen
cookie alone, as ADR-0007 §3.3 does for enrollment.

## 7. Terminals and apps in detail

### 7.1 What sharing a terminal grants, in the words the dialog uses

- **Can view:** "Bob sees this terminal live, including its scrollback, and anything it shows:
  passwords you type are hidden only if the program hides them. He cannot type."
- **Can type:** "Bob can type into this terminal. That means he can run any command as you on
  *laptop*, read and change your files there, and open your other terminals on it. Share this
  only with someone you would hand your unlocked computer to. Never share it because someone
  contacted you offering help or support." Re-authentication follows. The last sentence answers
  the documented Quick Assist pattern [P26].

### 7.2 "Can view": three independent layers

1. **Transport:** the stream is opened `ViewOnly`; stdin, signals and EOF from the browser are
   dropped [V `shell.go:367-377`].
2. **tmux client:** the attach is `tmux attach -f read-only,ignore-size` with a key table that has
   **no bindings** (ADR-0004 §6.4). Read-only alone is not enough: "only keys bound to the
   detach-client or switch-client commands have any effect" on a read-only client, and the
   default table binds `(`, `)` and `L` to `switch-client`, so a viewer could hop to the owner's
   other sessions [P27]. `ignore-size` keeps a viewer from resizing the others
   [V `shell.go:371-373`, P27].
   *Amended 2026-12-04 (implementation, §16 item 7):* tmux has no per-client key table (the
   `key-table` option is the session's, so it would be the owner's too), so "a key table that has
   no bindings" is met as **no binding, in any table, that a read-only client can run to any
   effect beyond detaching itself**: the engine rebinds the defaults that can, and refuses the
   view attachment while any other remains. `ignore-size` holds only while an ordinary client is
   attached, so the viewer's attachment also opens at the window's own size (§16 item 12).
3. **Engine:** a `view` stream's resize messages are ignored, and its SYN `mode` must be `view`.

Each layer is tested alone with the other two removed (S-06).

*2026-12-05 (§16 item 19):* the browser frame has a view mode of its own, set per connection by
the dashboard's `offer` (`mode: "view"`): it opens the stream as a view, sends nothing upstream
but history requests, and shows no chrome that suggests typing. It is not a fourth layer of the boundary
(the frame is the guest's, and a hostile one is assumed by layers 1 to 3); it keeps an honest
viewer's browser from sending what the engine would drop.

### 7.3 Several people on one terminal

- **Size:** tmux `window-size latest` (the default in tmux's source [P27]): "the size of the client
  that had the most recent activity", so the window follows the last typist; viewers never change
  it (`ignore-size`). *2026-12-05 (§16 item 18):* a viewer follows it: the engine resizes the view
  attachment to the window whenever the window changes size and tells the frame (terminal tag 7),
  which draws the whole window at that size inside its pane.
- **Presence:** the engine reports `attached_by` per terminal; the owner's tab and every
  participant's tab show who is connected and how ("Bob · can type", "Carol · viewing"). When a
  grantee attaches or leaves, the engine also shows a one-line tmux message in the session itself
  (`display-message`, [A] with `status off`), so a person at the machine sees it too.
- **Who typed:** tmux does not attribute input. Phase 2 adds an engine-side "last input by" per
  connection; phase 1 shows only who can type.
- **Disconnect** (one person, now) and **Stop sharing** (the grant) are on the owner's tab.
- **Clipboard:** the program-copy (OSC 52 write) permission is per machine in the browser; for a
  shared terminal it is keyed on the owner and machine, and its prompt names the owner ("A program
  in Alice's terminal wants to copy…"). Off until the grantee allows it. *2026-12-05 (G1, second
  review of #190):* while a guest who can type is attached, the terminal's program copy is off for
  everyone: no watch runs, so the owner's attachments are handed no copy either, since a copy
  around the owner's keystroke could come from what the typist runs. It comes back when the last
  typist detaches, and the first one's join line says `program copy is paused while someone else
  can type here`. The residual: a typist has a shell as the owner and can leave a program running
  that copies later, once the owner is alone. The copy note on every copy and the per-machine
  Allowed setting are the owner's control over that.
  *2026-12-05 (final review of #190):* **the pause is not a boundary once the typist has left.**
  It holds only while a typist is attached. A job they started and left behind (a background
  loop, a `sleep` before a `printf` of OSC 52, a program they ran under `nohup`) still writes
  OSC 52 into the pane after they detach, and once the watch is back the owner's attachment
  carries that copy like any other. Nothing in the engine can tell such a copy from the owner's
  own program's. What the owner has is the note shown with every copy (which says a program
  copied, and what) and the per-machine Allowed setting (Off, or Ask, keeps every copy off the
  clipboard). The watch comes back a fixed 3 s after the last typist detaches, not at once, and
  a typist who returns within that time keeps the pause without a restart: a reconnecting typist
  does not stop and start the watch each time (`copyResumeDelay`,
  `TestTypistReturnKeepsCopyPause`). The watch started again reads nothing until the owner's next
  input (ADR-0003 §7).
- **Recording:** none in phase 1. If added (phase 2, opt-in), recordings stay on the owner's
  machine; the CP never stores terminal bytes.

### 7.4 Apps

- **Can use** gives the grantee HTTP and WebSocket access to that one app through B's own origin
  label (ADR-0003 §3: `user_id` is the viewing user). B's cookies and storage for the app are B's,
  never A's.
- **The app's own security is the app's.** Copy: "Bob can use this app as any visitor could. If
  the app has no login of its own, he has whatever access it gives. Some apps (notebooks, dev
  servers with debuggers) let visitors run code on your machine."
- **Why app sharing waits for frames to move to `lemhost.app`.** In the same-site layout (ADR-0003 §8.1), an
  app's script runs same-site with B's dashboard: it can flood `Domain=lem.gg` cookies and evict
  B's session (a sign-out denial of service), and it may share a process with B's dashboard
  (Spectre-class reads). Today that app is the viewer's own; with sharing it is another person's.
  Coder reached the same conclusion: path-based apps share the dashboard's origin, so Coder
  blocks non-owners from them and requires subdomain apps for sharing [P38].
  ADR-0003 §8.2's second registrable domain is **`lemhost.app`**, already owned. **App sharing
  ships after app frames have moved there** (phase 1b), and the move ships only after ADR-0003's
  B-4, B-6 and B-8 pass in the cross-site profile on the lab instance (ADR-0006 §5.3). If they
  fail on a supported browser, app sharing waits for the owner's ruling under ADR-0006 §5.3; it
  does not ship same-site. Publications are a third site, `lemhosted.app` (ADR-0011 §7.1).
  *(Withdrawn 2026-12-08 with ADR-0011: there are no publications.)*
  *Status 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1):* the move is implemented as configuration (`LEM_ORIGIN_SUFFIX`, [`frame-domain.md`](../operations/frame-domain.md)) and the harness runs cross-site by default; production's move is **pending**. The control plane says `app_sharing` in `/v1/me` only when the frames are cross-site.
  *Amended 2026-12-09:* production's frames moved to `lemhost.app` on 2026-12-07 and to
  `lemhosted.app` on 2026-12-09 ([`frame-domain.md`](../operations/frame-domain.md)); app frames
  are on `lemhosted.app`, cross-site with `app.lem.gg`.

## 8. Lifecycle and UX

The flows and screens are in [`docs/design/sharing.md`](../design/sharing.md). The rules:

### 8.1 Flows

1. **Share.** Owner opens *Share* on a terminal or app → enters an email (or "Create a link") →
   picks a role and an expiry → for "Can type", reads the warning and re-authenticates → gets the
   link to send. B, if already signed up with that verified email, also sees it under **Shared
   with me → Invitations**. It is one **Share** dialog per resource: people at the top (this ADR),
   and, on an app, **General access** below it (publishing, ADR-0011;
   [`docs/design/publishing.md`](../design/publishing.md) §2). *(General access withdrawn
   2026-12-08 with ADR-0011: the dialog has people only.)*
2. **Accept.** B opens the link or the invitation → the page shows who invites (name, verified
   email and provider, as the CP knows them, never free text), what (machine alias, resource name,
   kind), the role in plain words, the expiry, and what B's connection reveals (below) → Accept,
   Decline, or Decline and block.
3. **Confirm.** The owner gets an in-app notice: "Bob Smith (bob@example.com · Google · on Lem
   since 2025) accepted your invitation to *build* on *laptop*. Give access?" → re-authentication →
   `share.grant` → active. If the machine is offline, the button says so and waits.
4. **Use.** B's **Shared with me** page and Workspace show the resource with the owner's name
   ("build · Alice's laptop"). Tabs to shared resources carry a "Shared by Alice" badge.
5. **End.** Owner: *Stop sharing*. Grantee: *Leave*. Either: block. Expiry. Resource stopped or
   deleted. Every end is final; sharing again is a new invitation.

### 8.2 Defaults

| | Default expiry | Maximum | Re-authentication |
|---|---|---|---|
| Invitation | 7 days | 7 days | — |
| Can view (terminal) | 7 days | 90 days | Owner, at confirm |
| Can type (terminal) | 24 hours | 30 days | Owner, at invite and confirm; grantee, within 12 h of connecting |
| Can use (app) | 7 days | 90 days | Owner, at confirm |
| Can use this machine (phase 3) | 24 hours | 30 days | As "Can type" |

Renewal before expiry is an owner action from the sharing list (a `share.grant` update with the
same ID, after re-authentication, §6.2). These expiries are fixed safety rules, not plan limits;
publications have their own (ADR-0011 §10.1). *(Publications withdrawn 2026-12-08 with ADR-0011.)*

### 8.3 Visibility and notices

- **Owner:** a *Shared* badge on the machine, terminal and app rows; one **Sharing** page under
  Settings & security listing every grant (shares and publications), invitation and its history;
  on each shared tab, the people connected now.
  *Amended 2026-12-08 (ADR-0011 withdrawn):* in this section and the next, every mention of
  publications (in the Sharing page, the per-grant notice, "Sign out everywhere", takedown notices)
  is withdrawn; grants are shares only.
- **A notice per grant** (share or publication) on every owner session for 14 days, as for
  machines added (ADR-0007 §3.4): "*build* on *laptop* shared with Bob (can type) DATE from
  NETWORK. Not you?", or "*notes* on *laptop* published DATE from NETWORK. Not you?", with
  **Review** and **Dismiss**. A grantee's **first** connection under a grant also raises a notice
  ("Bob connected to *build* for the first time"), as Live Share notifies the host on every join
  [P36]; later connections show only as presence.
- **Sign out everywhere** lists the grants made in the last 14 days (shares confirmed and
  publications created), with those made from another session pre-selected, under "Also stop
  these".
- **Grantee:** notices for an invitation received, access granted, and access ended (with the
  reason: stopped by owner, expired, resource gone).
- **What each side learns.** The accept page says: "Alice will see your name, email and that you
  are connected. Connecting directly shares your network address with Alice's machine." The owner
  sees the grantee's network as on the sign-ins page (IPv4 /24, IPv6 /48). WebRTC already shows
  each end the other's addresses.
- **No email in phase 1** (decided, §14 item 4). ADR-0007 §3.4: Lem has no email channel. Notices
  are in-app, publication takedowns included (ADR-0011 §12.2); the owner sends the link
  themselves. An email channel (invitations, "access granted", takedown notices) is one later
  decision for both ADRs (phase 2). *(Amended 2026-12-08, ADR-0011 withdrawn: the email channel is
  sharing's decision alone.)*

### 8.4 Events that end or change a share

| Event | Effect |
|---|---|
| Machine renamed (alias) | Grants follow the machine ID; grantees see the new alias |
| Terminal exits or is stopped; app deleted | Engine deletes its grants; CP marks them `ended`; tab shows "No longer available" |
| Same name reused for a new resource | No access (grants are by ID) |
| Machine removed | All its grants `ended`; connections closed with the machine (ADR-0002 §10) |
| Machine replaced (re-enrolled, ADR-0002 §11) or engine state lost | Grants are gone on the engine; reconciliation marks them `ended`; the owner is told to share again |
| Owner account disabled | Every grant suspended: no permits, connections revoked |
| Grantee account disabled or deleted | Its grants revoked |
| Either user blocks the other | Grants between them revoked; new invitations between them dropped silently |

### 8.5 Audit

**One vocabulary for shares and publications.** New `audit_events` types, each with actor, owner,
grantee (a user, or the kind `link`, `people`, `public`), machine, resource, role and network:

- grant lifecycle: `share.invited`, `share.accepted`, `share.declined`, `share.cancelled`,
  `share.granted` (a confirmed share or a new publication), `share.updated` (renewal, rotation,
  people or address change), `share.revoked` (stop sharing, unpublish), `share.left`,
  `share.expired`, `share.ended`, `share.taken_down`, `share.restored`;
- use: `share.connected`, `share.disconnected` (grantees); `share.visited` (each visitor permit
  request and its outcome, ADR-0011 §12.4);
- people and abuse: `user.blocked`, `user.reported`, `report.received` (a report from anyone,
  ADR-0011 §12.3);
- service: `publishing.switched` (the kill switch), `entitlement.set` (an admin override, ADR-0011
  §10.3).

The engine journals grant changes, grantee attaches and visitor admissions in its operation
journal (ADR-0004 §3.4). The owner reads a grant's history on the Sharing page; a grantee reads
their own.

*Amended 2026-12-08 (ADR-0011 withdrawn):* the vocabulary is sharing's alone. Not planned: the
grantee kinds `link`, `people` and `public`; `share.visited`; `publishing.switched`; visitor
admissions in the journal; the publication senses of `share.granted`, `share.updated` and
`share.revoked`. `share.taken_down` and `share.restored` were for ADR-0011's takedown command, which
is not built and not planned at this time (§9). `report.received` and `entitlement.set` are built and
stay.

## 9. Abuse and limits

- **Unwanted invitations.** Invitations appear only in the invitee's own Lem account and through
  a link; there is no free-text message, and names are shown as the CP knows them, sanitised
  (bidi and control characters stripped, as N-07). Lem sends no mail in phase 1, so its sender
  cannot be used for phishing (cf. abuse of Google Docs and GitHub notifications, [P24, P25]).
- **Block** (on an invitation, a share, or a user in Settings): ends shares both ways and drops
  future invitations from that user silently; the inviter is not told.
- **Report** (on an invitation or share): blocks, and records a report for the operator. Reports
  have **one table** (`reports`: reporter, a user or an anonymous visitor; subject, a user or a
  grant; reason; text; time) and one command, `lem-control admin reports` (no network admin API,
  ADR-0006 R-2's pattern). ADR-0011's anonymous report form writes to the same table (§12.3).
  *(Amended 2026-12-08, ADR-0011 withdrawn: the anonymous report form is not planned; the table
  as built still allows a report with no reporter.)*
- **Operator action.** `lem-control admin takedown <shr_id|host>` (ADR-0011 §12.2) works on any
  grant, a share as well as a publication: it sends `policy.revoke{grants}`, and the terms reserve
  the right to do it on abuse reports (below). *(Amended 2026-12-08, ADR-0011 withdrawn: the
  command is not built and no longer comes with publishing. Admin takedown of a share is not
  planned at this time; the operator can end a share by other means if needed.)*
- **Limits** (in-memory rate limits as ADR-0006 §9.3, counts in the database): **one table for
  shares and publications, in ADR-0011 §10.1**, read through one entitlements lookup (ADR-0011
  §10.3). *(Amended 2026-12-08: ADR-0011 is withdrawn, but its sharing rows and the lookup stay in
  force; its publication rows limit nothing.)* The rows for shares are invitations created, pending invitations, incoming invitations
  shown, active shares, people per shared resource, guest connections at once, failed link
  attempts and share expiry (§8.2).

- **Terms (not legal advice, for the owner's counsel).** The terms and acceptable-use policy need
  lines on: sharing access to a machine the user is entitled to share; responsibility for what
  grantees do; no use of sharing to deliver malware or phishing; Lem's right to suspend shares on
  abuse reports; and the privacy policy on storing an invitee's email before they have an account
  (retention: delete the address 30 days after an invitation ends).

## 10. Required tests

Every row plants the attack and must fail when the named control is removed (`SECURE:` in Go,
`[secure]` in Playwright).

| ID | Attack, with expected result | Control |
|---|---|---|
| S-01 | B requests a connection to A's terminal with no grant, an `invited` or `accepted` share, and an expired one → uniform 404, same body and timing class as a nonexistent resource | CP grantee authorization |
| S-02 | B lists A's machine resources, reads notices, renames, removes, replaces, operates → uniform 404 | Machine actions owner-only |
| S-03 | With the CP's check bypassed by a test hook (or a `shares` row planted in the DB), a validly signed guest permit for B → engine rejects: no grant | Engine grant list |
| S-04 | Engine: `grt` for another user; for another resource; `act` `terminal.attach` under a viewer grant; expired in CP time; tombstoned; `grt` on an owner permit; no `grt` for a non-owner → each rejected | §6.3 items 9.1–9.5 |
| S-05 | `share.grant` from a grantee principal (re-share), naming the owner, for a missing resource, or with a `link`, `people` or `public` grantee on a terminal or machine → refused | Owner-only `share.grant`; non-user grantees on apps only |
| S-06 | A viewer sends stdin, signals, a resize, the tmux prefix with `s`, `d`, `D`, `:`, `[` → session unchanged, other clients unchanged; each of the three layers tested with the other two removed | §7.2 |
| S-07 | Stop sharing with B connected → B's streams closed within 5 s; after an engine restart B's permit and grant are refused; CP partitioned → closed at ≤ 300 s; grant expiry with the CP down → closed at `not_after` | Revocation, persistence, lease, expiry timer |
| S-08 | Invitation for `x@` accepted by a verified `y@`; by `x@` at an issuer not marked email-trusted; by `x@` unverified → refused. Link invitation accepted by C → nothing granted before the owner confirms C | Email binding; confirm step |
| S-09 | Link token reused after acceptance, after 7 days, or guessed (11th failure) → refused; token stored only hashed | Single use, expiry, limits |
| S-10 | Confirm without a fresh re-authentication → `reauth_required`; confirm from a page built for another user → 403 `user_mismatch` | Step-up; `Lem-User` |
| S-11 | Grantee connects to a "Can type" terminal with a session last authenticated 13 h ago → `reauth_required` | Grantee check mode |
| S-12 | Terminal stopped, a new one created with the same name → B has no access | Grants by ID |
| S-13 | Machine offline when the owner stops sharing; it reconnects → `policy.revoke{grants}` before any `connection.request` is routed | Reconciliation |
| S-14 | Owner disabled; grantee disabled; either blocks the other → B's connections closed, no permit minted | Lease conditions; revocation fan-out |
| S-15 | Database restored to a state where a revoked grant is `active` → engine lacks it, CP marks it `ended`, B refused | Engine as source of truth |
| S-16 | B and A open the same app → different origin labels, separate cookie jars | ADR-0003 §3 labels (O-01) |
| S-17 | 21st pending invitation, 21st invitation in a day, 11th person on a resource (ADR-0011 §10.1) → 429 | Limits |
| S-18 | A viewer attaches → the owner's tab lists them within 2 s (`[secure]`) | Presence |
| S-19 | A program in a shared terminal writes OSC 52 → nothing reaches B's clipboard until B allows it for that owner and machine | Clipboard rule |
| S-20 | Owner's resource set to direct only → B's connection never uses a relay pair; B's own default direct only → the same | Transport rule |
| S-21 | Invitation from a blocked user → not shown, inviter sees "pending" | Block |
| S-22 | Each share state change → one audit event with actor and grantee | Audit |

## 11. Phasing

The order across both ADRs, and which steps need an engine release (each signed by the owner,
ADR-0005 §5.4), is ADR-0011 §20. This table is sharing's part of it.
*Amended 2026-12-08 (ADR-0011 withdrawn):* ADR-0011 §20 has lost its publishing steps; this table
is the whole order, with ADR-0011 §20's steps 1-4 as its record of the shared groundwork, the
frame-domain move and app sharing (ADR-0013 for phase 1b).

| Phase | Ships | Engine (release?) | CP and wire | Dashboard |
|---|---|---|---|---|
| 0 | Decided 2026-12-04 (§14). Left: the `pv` number, settled by whichever of this and ADR-0009 lands second (§6.2) | — | — | — |
| **1** | **Share one terminal with one named Lem user, "Can view" or "Can type", revocable, with presence** | **Release** speaking the next `proto` version: grant list, `share.grant`, the guest permit (`grt`), `terminal.view` (three layers), `policy.revoke{grants}`, expiry timer, `attached_by`, tmux join message; admission of `app.open` under a grant, ready for phase 1b | Migration (next free number, checksummed): `shares`, `user_blocks`, `reports`, and the shared entitlements groundwork (`users.plan`, `entitlement_overrides`, `entitlements.For`, ADR-0011 §10.3); schema.json changes; grantee authorization; invite, accept, confirm; reconciliation; lease conditions; notices; audit; the share rows of ADR-0011 §10.1 | The Share dialog's people section, invitation and accept pages, Shared with me, presence on tabs, Sharing page, notices, block, report |
| 1b | Share an app ("Can use") | None (phase 1's release already admits `app.open` under a grant) | App frames on `lemhost.app`, after B-4, B-6 and B-8 pass (§7.4; ADR-0011 §20 step 3) | Share on apps |
| 2 | Renewal reminders, "Request access" (grantee asks; owner approves: Teleport access requests [P14]), "last input by", optional recording on the machine, an email channel (~~one decision with ADR-0011~~ sharing's decision alone, 2026-12-08), engine-local `lem share list|revoke` (with ADR-0004 §10's local API) | **Release**: input attribution, local CLI | Email channel, if decided | — |
| 3 | "Can use this machine"; per-guest container shells (a real boundary for typing) | **Release**: machine grants; container provider (ADR-0004 §4.3) | Inheritance rule (§4) | — |

**Review points.** Independent adversarial review (implementer → reviewer → the same reviewer
verifies) of: the engine's admission and grant store with the guest permit's parsing; the CP
authorization generalisation, swept route by route with a second account holding a grant; the
invite, accept and confirm flow; view-only confinement. The new `pv` joins ADR-0002's pending
external review of the peer-binding protocol. The end-to-end harness gains a third user (a grantee
browser) in the probe and in Playwright; phase 1 merges only with the gate green on every lane.

## 12. Seam with publishing (ADR-0011)

*Withdrawn 2026-12-08 with ADR-0011:* there is no publishing, so there is no seam; the table is kept
as history. What still holds, for sharing alone: one grant shape and store with `user` grantees
only; created or widened only by `share.grant`, removed by `policy.revoke{grants}` or expiry; the
guest permit as the one non-owner permit; one Share dialog with people only and one Sharing page;
one audit vocabulary (§8.5, as amended); one limits table and one entitlements lookup (ADR-0011
§10.1's sharing rows and §10.3, built and in force); one `reports` table (built). Takedown on any
grant is not built and not planned at this time (§9). `lemhosted.app` holds no publications;
since 2026-12-09 it is the hosted frames domain (§7.4, amended 2026-12-09).

Each fact is stated once; this list says where.

| Seam | Settled | Stated in |
|---|---|---|
| One grant shape and store, engine-held, CP-mirrored; a publication is a grant whose grantee is `link`, `people` or `public` | Yes | §5.1, §6.1 |
| Non-user grantees on apps only, refused by the engine elsewhere | Yes | §5.1, §6.3, S-05; ADR-0011 P-02 |
| Created or widened only by `share.grant` (owner operation permit, re-authentication); removed by `policy.revoke{grants}` (unpublish is "stop sharing") or expiry | Yes | §6.2; ADR-0011 §8.2 |
| Guest and visitor permits: one family, both name the grant (`grt`) | Yes | §6.2; visitor-only claims in ADR-0011 §8.1 |
| The phase-3 edge presents an ordinary visitor permit | Yes | ADR-0011 §14 phase 3 |
| One Share dialog: people on top, "General access" below; one Sharing page | Yes | §8.1, §8.3; [`docs/design/sharing.md`](../design/sharing.md), [`docs/design/publishing.md`](../design/publishing.md) |
| One audit vocabulary (`share.*`) | Yes | §8.5 |
| One limits table, one entitlements lookup | Yes | ADR-0011 §10.1, §10.3 |
| Block and report: one `reports` table; takedown on any grant | Yes | §9; ADR-0011 §12.2-§12.3 |
| Three sites: `app.lem.gg` (dashboard), `lemhost.app` (frames of your own and shared apps), `lemhosted.app` (publications) | Yes | Terms (top); §7.4; ADR-0011 §7.1 |
| A "specific people" publication is not a share: a visitor has no Lem account and never becomes a grantee | Yes | ADR-0011 §6.4 |

## 13. Changes to earlier decisions

Accepted 2026-12-04. Each row below carries a dated amendment note in the document it changes;
`docs/protocol/messages.md` changes with the code, not before.

| Where | Today | Becomes | Kind |
|---|---|---|---|
| PLAN decision 8 | Sharing post-alpha, enabled from the dashboard | Unchanged for granting; removal may also be local (phase 2 `lem share revoke`) | Extends |
| PLAN P6 gate "revocation bounded" | Undefined bound | Seconds healthy, ≤ 300 s partitioned, expiry enforced by the engine | Defines |
| ADR-0002 §2 item 1, §4 "alpha authorisation is owner-only" | Owner only | Owner, or an active grant on that resource | Reverses (as planned) |
| ADR-0002 §8.1 claim rules | `pv: 1` only, no `grt` | The next `pv` with `grt`; new action `terminal.view` (§6.2) | Extends |
| ADR-0002 §8.3 item 9 | `Principal == Owner()` | Owner, or the §6.3 grant check | Extends |
| ADR-0002 §10 | Lease conditions on the connection's user and session | Plus grant active, owner active, no block; new revocation rows; reconciliation on `hello` | Extends |
| ADR-0002 §12 | "DB write access = CP compromise" | Not for granting access (§6.6) | Narrows a residual |
| ADR-0002 §14 | Sharing seam open; CP trust versus owner-signed intent undecided | Engine-held grants added by owner operation permits; owner-signed grants stay LATER | Decides |
| ADR-0004 §3.1, §6.4 | "An additive per-resource audience field" | A separate engine grant list keyed by resource ID (one place to revoke, expire and report) | Changes the shape |
| ADR-0004 §3.4 | Four operation kinds | Plus `share.grant` | Extends |
| ADR-0004 §4.1, §6.3 | `AttachView` refused (`unsupported`) | Supported for `terminal.view` with the three layers | Builds the LATER |
| ADR-0004 §9, messages.md | `policy.revoke{epoch, permit_ids}`; inventory without grants | `+grants`; inventory `grants`, `attached_by`; all in a new `proto` version, not a `hello` capability | Extends |
| ADR-0003 §8.2, Q1 | Second domain: decide before public sign-up | Decided: `lemhost.app`; frames move there, after B-4, B-6 and B-8, before app sharing | Decides |
| ADR-0006 §3.6, §9.3 | Guest pays own relay quota; abuse controls | Unchanged; sharing limits added (ADR-0011 §10.1) | Extends |
| ADR-0007 §3.3, §3.4 | Re-authentication for enrollment approval and replacement; machine notices | Also for "Can type" invitations and every `share.grant`; grantee check mode; grant notices; sign out everywhere offers to stop recent grants | Extends |
| v0.1.5 direct only | Owner's scopes | Stricter of the owner's effective setting and the grantee's default | Extends |
| ADR-0003 implementation notes (`Lem-User`) | Page bound to its user | Unchanged; grantee routes bound the same way | Confirms |

## 14. Owner decisions (2026-12-04)

The owner accepted every recommendation as written. Recorded with each:

1. **Owner confirmation for every grant** (invite → accept → confirm): **yes**, in phase 1. It
   defeats forwarded invitations and email pitfalls, keeps the owner present at the one moment
   access is granted (the future owner-signed grant needs that), and costs a click. Revisit
   auto-activation for email-bound app shares once email exists.
   *Amended 2026-12-06 (§18):* an invitation bound to an email gives access when its invitee
   accepts it; the owner's yes is the fresh sign-in to make it. A link invitation keeps the
   confirm.
2. **Default and maximum expiry:** §8.2. "Can type" 24 h (max 30 days), view and app 7 days (max
   90 days), no "never".
3. **App sharing before frames leave `lem.gg`: no.** The second registrable domain is
   `lemhost.app`, already owned; frames move to it after ADR-0003 B-4, B-6 and B-8 (§7.4).
   Terminal sharing ships without it.
   *Amended 2026-12-09:* the frames moved to `lemhost.app` on 2026-12-07 and on to
   `lemhosted.app` on 2026-12-09; `lemhost.app` is retired and kept registered.
4. **Email: none in phase 1** (in-app plus a link the owner sends). An email channel is one later
   decision with ADR-0011, since both would add a sending domain and SES (ADR-0007 §3.2 costs).
   *(Amended 2026-12-08, ADR-0011 withdrawn: the decision is sharing's alone.)*
5. **"Can type" in phase 1: yes**, with the honest copy, re-authentication on both sides, 24-hour
   default and presence. Pair work is the main reason to share a terminal.
6. **The grantee's network shown to the owner: yes**, at /24 or /48 as on the sign-ins page,
   disclosed on the accept page.
7. **Participants see each other: yes.**
8. **Machine-level sharing: phase 3**, after demand, and ideally with per-guest container shells.
9. **Recording: not in phase 1**; later opt-in, stored only on the owner's machine.
10. **Free limits:** the one table of ADR-0011 §10.1. *(Its sharing rows stay in force after
    ADR-0011's withdrawal, 2026-12-08.)*
11. **Sign-up gate:** invitations never bypass it (ADR-0006 R-2).

## 15. Alternatives considered

| Alternative | Why rejected |
|---|---|
| CP vouches alone (grants only in the CP; engine accepts any validly signed non-owner permit) | Simplest, but a CP authorization bug or a database row grants shell access; the owner asked for defence in depth and the engine is the stated final authority |
| Owner-signed grants now (a key on the owner's device signs each grant) | The real fix for a compromised CP, but needs a per-owner key ceremony on every machine and browser; the confirm step keeps the door open |
| Multi-member tenants (B joins A's tenant) | Gives B tenant-wide reach; per-resource grants are the least privilege; organisations stay LATER |
| Share by link alone (anyone holding it gets access) | A forwarded or leaked link is shell access; the link here only proposes, the owner confirms |
| Email as the grantee identity | Not stable or unique across providers [P15, P16] |
| Lem handles | A namespace to police for little gain |
| Read-only by a separate tmux session mirrored by the engine | More code than tmux's own read-only client, and no stronger with the three layers |
| A separate OS user per grantee now | The real boundary, but needs root or a container runtime (ADR-0004 §11: user only); phase 3 with containers |
| Owner approves each join, and re-confirms every 30 minutes (Chrome Remote Desktop [P41], Live Share's `guestApprovalRequired` [P36]) | Right for one-off remote support, wrong for a standing share between colleagues; the owner already confirms the grant, sees presence and can disconnect. A per-grant "ask me each time" option can come later |
| Teleport's moderator role (watch and terminate, no input) [P14] | The owner already has Disconnect; a third role adds a concept no phase needs |
| Per-resource audience field in each resource row (ADR-0004 §6.4) | Scatters grants across kinds; one list is simpler to expire, revoke, reconcile and report |
| OpenFGA, SpiceDB, Cedar, OPA, Casbin, Biscuit, UCAN | §4 |

## 16. Implementation notes: phase 1, the engine (2026-12-04)

Branch `feat/sharing-2b-engine-grants`. No decision above changes. Where the text allowed two
readings, the code takes the stricter one; each is listed here.

1. **Numbers.** Sharing is control version **2** (`wire.VersionSharing`); the engine offers
   `proto: [1, 2]`. Sharing landed before ADR-0009, so the guest permit is **`pv: 2`**
   (`protocol.PermitVersionGuest`); owner and operation permits stay `pv: 1`, and `grt` is
   refused in `pv: 1`. In `schema.json`, members new in version 2 carry `"since": 2`, and the
   five handshake messages carry `"frozen": true` (always `v: 1`). On a session at 2 every other
   message carries `v: 2` both ways; a message at the other version is a protocol violation
   (4002), as is a version-2 member on a session at 1.
2. **`share.grant` is an ADR-0004 operation document**, `{key, kind: "share.grant", target:
   {kind, id}, args: {grant_id, grantee, role, not_after, display?}}`, rather than §6.2's flat
   object, so the operation permit's `rqh`, idempotency key and outcome rules apply unchanged.
   The CP builds it from the owner's request.
3. **The engine enforces §8.2's maxima** as well as the CP: `not_after` after the engine's CP
   now, and at most 30 days ahead for "Can type", 90 for the others. It also refuses a grant ID
   it holds with another grantee, resource or role (§6.2: a new grant), a tombstoned ID (a grant
   delayed past its revocation stays dead; `policy.revoke` tombstones unknown IDs too), and a
   257th grant.
4. **`attached_by` is a top-level member of `inventory.snapshot`**, a list of `{resource, sub,
   mode}` (at most 1024), not a member of each terminal item: the strict JSON reader's depth limit
   is 4. It lists the owner's own attachments too, and every attach and detach bumps
   `inventory_seq`, so the owner's tab updates within the snapshot debounce (S-18).
5. **Program copies are off for every guest attachment** until the per-owner prompt of §7.3 and
   S-19 exists. *2026-12-05, with v0.1.6's input gate (#189):* the watch reads the panes only
   around the input of an attachment that takes copies. A guest's copies are off before that input
   hook is set, and it is set only for an attachment that takes copies; a view attachment drops its
   input before the hook. So a guest's input, a typist's or a viewer's, never opens the gate, and
   no guest is handed a copy (`TestGuestInputOpensNoCopyGate`). While a typist is attached there
   is no watch at all (§7.3, `TestTypistPausesProgramCopy`). *2026-12-05:* it starts again 3 s
   after the last typist detaches, unless one attaches meanwhile (§7.3, which also says why the
   pause is no boundary once the typist has left).
6. **A viewer may read the history** (tag 6, read-only `capture-pane`): §7.1 shares the terminal
   "including its scrollback". Scroll (tag 5) moves the shared pane, so a view stream drops it.
7. **Layer 2 hardening.** tmux runs a key binding for a read-only client only if every command
   in it is marked `CMD_READONLY` (`key_bindings_dispatch`, `cmd_list_all_have`); mouse input
   from a read-only client is dropped before any binding. Re-derived from the tmux source
   (read, not built) of each version Lem supports:

   | Command (alias) | `CMD_READONLY` in | What a read-only client could do with it |
   |---|---|---|
   | `detach-client` (`detach`) | 3.2a to 3.8 | alone: detach itself. `-a`, `-s`: detach other clients; `-P`: hang up the client's parent; `-E`: run a shell command in the owner's account |
   | `list-clients` (`lsc`) | 3.2a to 3.8 | `-F`, `-f` are formats, which run `#(...)`; its output names the other clients and their sessions |
   | `switch-client` (`switchc`) | 3.2a to 3.8 | move to another session; `-r` clears the client's own read-only flag |
   | `attach-session` (`attach`) | 3.3a to 3.8 (not 3.2a) | `-f !read-only` clears it; `-t` moves the client |
   | `copy-mode` | 3.7a, 3.8 (not 3.6a) | put the pane, shared with the owner, into copy mode: the owner's keys then go to copy mode |
   | `send-keys` (`send`) | 3.7a, 3.8 (not 3.6a) | for a read-only client only `-X` with copy mode's moves, scrolls and `cancel`: move or end the owner's copy mode |

   No other command is marked (`suspend-client` is not). The engine reads `list-keys` before
   every view attachment and refuses it (`unavailable`) if **any binding in any key table** has,
   as **any** of its commands, `switch-client`, `attach-session` or `list-clients` with any
   arguments, or `detach-client` with any argument; aliases included. That is stricter than tmux
   (which needs all of a binding's commands to be marked) and does not depend on the
   `key-table` or `prefix` options, which may change at run time. A command nested in another's
   argument (`if-shell`, `display-menu`, as tmux's own menus carry `switch-client`) is not one of
   the binding's commands: tmux runs it only when the outer command runs, and none of those is
   marked. Before every view attachment the engine rebinds `(`, `)` and `L` through
   `if-shell -F 1` on the **whole Lem tmux server**, the owner's clients included: for the owner
   they do what they did, a viewer cannot run them. `units/tmux.conf` is left unchanged, so an
   update asks for no terminal server restart (the macOS and Linux legacy cases check that it is
   v0.1.3's byte for byte). Prefix `d` (`detach-client` alone) still detaches the viewer itself.
   *2026-12-05:* `list-keys` prints a table's name unescaped, so a name with a space shifts the
   words and the command would be read from the wrong one. A line is also refused if one of those
   commands appears anywhere in it as a bare word (outside quotes and `{ }`), `detach-client` or
   `detach` followed by a bare word other than `\;`, or if its quotes or braces do not close
   (a table name with a quote or brace). The default bindings of tmux 3.2a, 3.3a, 3.4 and 3.5a pass
   (`testdata/list-keys-*.txt`, captured with `units/tmux.conf` and the hardening); menus carry their
   commands in `{ }` from 3.3a, in quotes in 3.2a.
   *2026-12-06 (tmux 3.6a, 3.7a, 3.8; re-derived from their source and measured):* those versions'
   defaults were refused, so a view attachment failed there. Each new default, classified:
   - 3.6a and later bind a click on the status line, `MouseDown1Status`, to `switch-client -t =`.
     Harmless for a viewer: tmux drops every mouse event of a read-only client before it looks up
     a binding (`server_client_key_callback`, the same in 3.2a to 3.8). Passed as that exact line
     only (`viewerHarmless`); measured: the owner's click on the status line switches the window,
     the viewer's does nothing.
   - 3.8 binds prefix `g` to `switch-client -T move`: with `-T` and no other flag tmux only sets
     the client's own key table for its next key (`cmd_switch_client_exec` returns right after;
     `-r`, read before it, is not given; no `-c`, so the viewer's own). The `move` table's bindings
     are checked as every table's. Passed as that exact line only.
   - 3.7 makes `copy-mode` and `send-keys` `CMD_READONLY` ("Allow copy mode to work for readonly
     clients"): measured on 3.7a and 3.8, a read-only client's prefix `[` put the owner's pane in
     copy mode, PageUp scrolled it and `q` ended it (3.6a: nothing). Not harmless, so on a tmux
     from 3.7 (or one whose version cannot be read) both join the refused commands, and before each
     view attachment the engine rebinds, through `if-shell -F 1`, every binding of the `prefix`,
     `root`, `copy-mode` and `copy-mode-vi` tables that runs one of them as its own command (about
     130 of tmux's defaults: prefix `[` and PageUp, a click on a pane, and copy mode's keys). It reads
     each through `list-keys -T table -F` (3.7 and later), whose key and command are separate
     fields, so nothing is read from the wrong word. For the owner the keys do what they did
     (measured: copy mode in, scroll, out; a click selects the pane); a binding the engine cannot
     pass back unchanged, or one in another table, is refused as before. Also from 3.7, `send-keys`
     from outside tmux picks the client used last, which may be a viewer, and refuses keys for it.
     The engine does send keys: its scroll (`Scroll`, a touch drag) sends Up and Down to a
     full-screen program. On that refusal it runs again with `-c` naming a client of the session
     that is neither read-only nor in control mode; with none, the scroll does nothing
     (`TestScrollWithViewerLast`).
   The word after `-T` is now never read as a command (it is the table's name, or its first word),
   as tables `copy-mode` and `copy-mode-vi` carry a command's name.
   *2026-12-06, review of #199:*
   - **The server's version, each time.** The read-only set is the tmux *server's*
     (`display-message -p '#{version}'`), read at every view attachment and every check (every few
     seconds while one is open), never `tmux -V` of the binary on `PATH`, which Capabilities
     keeps: a tmux upgraded under a running engine starts a newer server when the last terminal
     closes, and the engine would otherwise go on rewrapping (or not) for the old one.
   - **Audited versions only.** The set comes from one table in code, `viewerAudit`
     (`internal/engine/resources/internal/tmux/viewaudit.go`): for every tmux release from 3.2 to
     3.8 (3.2, 3.2a, 3.3, 3.3a, 3.4, 3.5, 3.5a, 3.6, 3.6a, 3.6b, 3.7, 3.7a, 3.7b, 3.7c, 3.8), the
     commands its `cmd-*.c` marks `CMD_READONLY`, as the table above has them. Every command of
     the server's set is refused (but `detach-client` alone), and `switch-client`,
     `attach-session` and `list-clients` on every version. A server whose version is not in the
     table gets no view attachment: a newer release ("tmux 3.9 is newer than Lem has checked for
     view-only sharing (newest checked: 3.8); update Lem"), a build from master or a next branch
     (`next-3.9`), anything it cannot read. The guest sees "view attachment not possible", as for
     any other refusal of the guard; the reason is in the engine's log (once per version) and
     the error's local detail, and the guard's check ends open view attachments with it.
   - **The tmux canary** (`.github/workflows/tmux-canary.yml`, `scripts/tmux-canary.sh`; weekly,
     by hand, and on pull requests that change it or the table) reads `CMD_READONLY` from the
     source of every tmux release from 3.2 and of master (`scripts/tmux-readonly.sh`) and fails
     when a release is missing from `viewerAudit` or differs from it, when master differs from
     the newest, or when an alias is unknown, saying what to audit. It is not a merge gate: a
     tmux release, not a pull request, turns it red. The network is used only while its fetch
     stage builds.
   - **Notes kept.** The rewraps keep each binding's note (`-N`, the prefix `?` list), read as
     `#{q:key_note}`; so do `(`, `)` and `L`.
   - **A `\;` that may be an argument.** `list-keys` prints a `;` argument (`send-keys \;`
     types a semicolon) as it prints a separator, so a binding is rewrapped only if each bare
     `\;` is followed by the name of one of the server's commands (`list-commands`) and none is
     `\;\;`; any other is left, and refused.
   - **What stays and what can slip.** The rewraps live in the owner's tmux server until it exits:
     the owner's own `list-keys` shows them as `if-shell -F 1 "..."`, and they do for the owner
     what the bindings did. Between the engine's `list-keys` and its `bind-key` batch the owner
     may change a binding; the batch then writes the older command back over it (a lost update,
     for the owner only; the check that follows still reads what is there). Client hooks
     (`client-attached`, `client-session-changed`, and others) run for a viewer's events as for
     anyone's, with the viewer as the client; a hook is the owner's own configuration and runs
     no binding.
   - **A tmux 3.8 job in CI.** The Go workflow's `go (tmux 3.8)` job builds tmux 3.8 from its
     pinned tarball (`docker/go.Dockerfile`, `TMUX`) and runs the tmux provider's tests and the
     engine's terminal and sharing tests on it (`LEM_GO_TEST_TMUX=3.8 scripts/go-test.sh`), so the
     rewraps and the copy-mode refusals run against a real server that needs them on every pull
     request; the main job's Debian tmux is 3.3a. A `go (tmux 3.2a)` job beside it runs the same
     tests on the oldest tmux supported (Ubuntu 22.04's) (*2026-12-05*).
8. **Layer 3 is an allowlist**: on a view stream the host passes only tag 6 (history).
9. **The join line** is `display-message` on each attached client but a control-mode
   one, prefixed `Lem: `. Only guests are announced. A guest's display name is quoted and loses
   any `"` of its own (*2026-12-05*), so a name like `Bob left, Carol joined (can type)` reads as
   one name, never as the line's own words. Its text is reduced to letters, digits,
   combining marks, the space and `. , ' " - _ ( ) @ + & : ! ? /`: display-message passes its
   template through strftime (`%`) and tmux formats (`#{}`, `#()` runs a command), and the
   status line through styles (`#[...]`), so with neither `#` nor `%` nothing applies in any
   version; control characters, bidi and other format characters (Unicode Cf) and line
   separators go too. A name is cut at 40 characters. Lines are coalesced per terminal: at most
   one every 2 s. *2026-12-05:* a line is about people, not attachments (one guest may hold two, a
   typist may also view, and two guests may show the same name): what it says of a guest is
   derived from that guest's live attachments, by subject, against what the last line showed.
   `joined (viewing)` when they appear; `joined (can type)` when they hold a can-type attachment
   after holding none, a viewer included; `now viewing` when they lose their last can-type
   attachment but still view (also after a `joined (can type)` in the same line, for one who
   could type only between two lines); `left` only when their last attachment closes, also for
   one who came and went between two lines, and `left (could type)` for one not shown able to
   type who held a can-type attachment since the last line. So the owner is never left believing
   that someone who can type cannot, nor that someone present has left. tmux cuts a line at the
   client's width, so the line puts every can-type join first (two departures with 40-character
   names alone take more than 80 columns, and a hidden can-type join is the dangerous direction),
   then departures, at most two named and the rest counted (`3 more left`), the copy-pause
   notice, viewers while there is room for three entries, and last the counts (`2 more
   viewing`); nothing is dropped.
   A name with no letter or digit, which would show as `""`, is `Someone`, as is no name. tmux
   3.2a (Ubuntu 22.04) parses `display-message -c` as a flag with no client. *2026-12-05 (final
   review of #190):* on that usage error **no line is shown**. The fallback this item described
   (`display-message` without `-c`, once per session) goes to the client tmux picks, which is the
   most recently active one, possibly a client of another session, i.e. another of the owner's
   terminals, naming this terminal's guest there. The engine logs that it showed no line
   (`tmux.ErrNoNotify`) and the tab's presence (`attached_by`, item 4) is the only notice on such
   a machine (`TestNotifyOnTmux32a`: two sessions with a client each, nothing is sent without
   `-c`).
10. **`state.json` schema 2** holds the grants and tombstones. It is written only while there is
    one, so an engine from before reads a file with none; one that finds schema 2 runs degraded and
    never rewrites it (T29). The release manifest keeps `format state 1` (ADR-0005 §8.3): schema 2
    is written only once a share exists, and the rollback floor reads the schema on disk. Declaring
    2 would ask every user to consent to a format most machines never write, and refuse every
    non-interactive update (`curl | sh`, the installer harness's chain and legacy cases).
    *2026-12-05:* a sharing release also declares `format statereads 2`, the newest schema it
    reads, and the floor compares the disk with that (ADR-0005 implementation notes §U). Without
    it, once a share was written, every rollback onto a sharing release was refused, the automatic
    one after a crash (I-11) too, leaving the machine on the release that failed. Now a rollback
    from one sharing release to another goes through; one onto a release from before sharing
    (v0.1.6 and older) is still refused once a share is on disk, since that engine cannot read it;
    an explicit `--allow-downgrade` onto such a release is refused the same way, the disk read
    again once the engine is stopped. One bad cell remains: the first sharing release fails its
    health check after a share was confirmed inside the health window; the crash rollback onto
    v0.1.6 is refused (v0.1.6 cannot read the share), so the machine stays on the release that
    failed, and only a forward update to a fixed release recovers it. `statereads` is a
    format kind, the open set the frozen grammar keeps, so the released updaters (v0.1.4 to
    v0.1.6, checked on their own code) ignore it and update forward unchanged.
11. **Grantee kinds:** version 2 has only `user`; `link`, `people` and `public` come with app
    sharing (phase 1b), in the version that defines them.
12. **A viewer never sizes the window.** tmux ignores an `ignore-size` client only while an
    ordinary one is attached (`resize.c`, `ignore_client_size`; a control-mode client does not
    count), so a viewer alone would size the owner's window to the guest's browser. The
    view attachment opens its PTY at the window's own size, plus the status lines, never the
    SYN's, and the SYN reply carries that size (`cols`, `rows`) for the frame to draw at; outside
    2 to 1000 it is refused. Its resize is dropped (layer 1). One case remains: if the owner
    resizes the window while a viewer is attached and then leaves, the viewer alone sizes the
    window back to the size it opened at. *2026-12-05:* left as it is. *Later on 2026-12-05
    (item 18):* closed. The view attachment now follows the window's size, so a viewer left alone
    holds the owner's last size, not the one it opened at, except for a resize in the last poll
    interval (at most 250 ms) before the owner left. Ending view attachments
    when the window's size changes would close it, but the frame does not reopen a stream that
    ended, so every resize by the owner would disconnect every viewer; that waits for a frame that
    reopens (or a size message on the stream). `TestS06ViewAtSYNSizePlanted` shows, on the tmux of
    the test image, that a viewer alone at its SYN's size does resize the window, so the control
    `TestS06ViewerAloneKeepsWindowSize` checks is a real one.
13. **Attachment cap.** Of the 8 attachments per terminal (ADR-0004 §4.1.3), guests together may
    hold at most 6, so the owner can always attach, and one guest at most 2. *2026-12-05:* counted
    per person (the guest's `sub`) per terminal, not per connection: one guest with three
    connections took all six guest slots. The cap is checked before any tmux work (hardening,
    `list-keys`, the window's size), so a refused SYN costs the multiplexer nothing, and again
    as the attachment is counted.
14. **Tombstones** live `ShareTombstoneRetention` (minutes) and are pruned, with shares past
    `not_after`, on every write once CP time is known; the engine writes as soon as one is due, so
    `state.json` returns to schema 1 when nothing is held. At most 4096 are kept; past that the
    soonest to expire go first.
15. **Sharing is dark on a version-1 session.** Unless the session negotiated version 2, the
    engine refuses every guest permit, `share.grant` and view SYN, and a session that comes back
    at 1 ends every guest connection, whatever the engine holds. Each new session re-anchors CP
    time and re-arms every guest lease's expiry on it.
16. **Guests' history has its own budget**: one capture at a time across all guests, at most one
    every second, within 16 MB, so guests never queue the owner's history.
17. **The bindings are checked while anyone views** (2026-12-05). Item 7's check ran only before
    each view attachment, so a binding added mid-share (the owner sourcing a tmux.conf whose plugin
    binds `switch-client` at the top level) gave an attached viewer's tmux client session-hopping
    behind layers 1 and 3. While any view attachment is open, the engine runs the same check every
    3 s (one `list-keys` for the whole server, whatever the number of viewers). If it fails, or
    cannot be made, every view attachment ends; its frame shows "viewing ended: a key binding in
    this terminal could let a viewer act on it" before "[session ended]". A new view attachment is
    hardened and checked as before, so it is refused while the binding stays. The owner's
    attachments are untouched (`TestViewGuardEndsViewersOnUnsafeBinding`, real tmux).
18. **A view follows the owner's size** (2026-12-05). While any view attachment of a terminal is
    open, the engine reads its window's size (`display-message -p` of `window_width`,
    `window_height` and the status lines, as at the SYN, item 12) every **250 ms**; when it
    differs from what a view attachment has, the engine sets that attachment's PTY to it and
    sends the frame **terminal tag 7, "size"** (`[7][cols u16 LE][rows u16 LE]`, exactly 5
    bytes, each 2 to 1000; `wire.EncodeSize`, `protocol/vectors/wire/terminal-size.json`) on the
    view stream, the tag first, so the frame has the size before tmux redraws at it. Tag 7 is
    engine to frame only and only on view streams; the host's view filter still drops every tag
    from the frame but 6 (item 8), a frame's own tag 7 included.
    - **A poll, not an event.** tmux tells only control-mode clients of a size change
      (`%layout-change`, `%client-session-changed`); a viewer's client is an ordinary one, and the
      engine attaches no control-mode client at all (program copy reads through `pipe-pane`,
      ADR-0003 §7). One per viewed terminal just for this would bring back tmux's control-client
      crashes (3.2 to 3.6) and abort hazard (a client that stops reading). The poll runs
      only while a view of that terminal is open (one goroutine per viewed terminal, ended with
      the last view), costs one `display-message` per terminal per 250 ms whatever the number of
      viewers, and its timeout is 2 s.
    - **Coalesced.** Each view attachment holds the size it wants; one loop per attachment applies
      the latest and drops the ones in between, so a burst of resizes (a window dragged) is at
      most one resize per poll per viewer, ending at the last size.
    - **A viewer never sizes the window** still holds: the resize is the engine's, to the window's
      own size, and the viewer's own (a tag 4) is dropped as before. With the owner gone, tmux
      sizes the window by the viewer (item 12), and the viewer is at the owner's last size, so
      the window keeps it.
    - **The viewer becomes tmux's latest client.** The engine's resize of a view PTY is activity
      of that tmux client, so with `window-size latest` tmux may count the viewer as the latest
      client. Its own size is ignored while the owner is attached (`ignore-size`), and it is the
      owner's size, so the window's size does not change; what can change is only what tmux
      decides by the latest client for the owner's own display (with several owner clients at
      different sizes, which of theirs the window takes next).
    - **Stopped with the engine.** The followers and the guard (item 17) run under the manager:
      `Close` stops them, cancels a tmux call in flight and waits for them, so none runs a tmux
      command after `Close` (`TestCloseStopsViewFollowers`).
    - Tests (real tmux): `TestS06ViewerFollowsOwnerSize` (the owner resizes; the viewer's PTY,
      tmux client and frame follow; a hostile view's resize and stdin change nothing; a burst
      ends at its last size within a bounded number of resizes; the owner leaves and the window
      keeps its size. Planted, without the follow: the viewer stays at its first size and, alone,
      sizes the window back), `TestFollowCoalesces`, `TestViewStreamSizeMessages` (host: the
      SYN's size, tag 7 out, a hostile frame's tags 0, 4, 5 and 7 dropped),
      `TestS06ViewerAloneKeepsWindowSize` unchanged.
    - Old frames: tag 7 is a tag term.js did not know, and it ignored it (it reads 1, 2 and 6).
      Only a frame with view mode opens a view stream, so an old frame never gets one.
19. **The frame's view mode** (2026-12-05; `internal/control/web/term.js`, `lem-frame.js`). The
    frame channel's **`offer`** (one per connection, sent once the permit is minted) gains an
    optional **`mode`**, whose only value is `"view"`: the connection's permit only views
    (`connection.create.response`'s `mode` is `view`). Absent, the connection controls. The mode
    is per connection, not on `init` (sent once, before any permit): a later connection of the same
    frame may be offered the other mode, and the frame applies each before its stream opens. With
    `"view"` the frame:
    - opens its SYN with `mode: "view"` and `copy: false`;
    - sets its grid to the SYN reply's `cols` and `rows`, and then to each tag 7, never to the
      pane: the grid is drawn in the largest font up to the usual one at which the whole window
      fits the pane, centred, the rest of the pane hatched; below 4 px it is scaled down, so
      nothing is ever cropped;
    - sends **no DAT but tag 6** (one gate in its single send path), and has xterm make no input
      at all (`disableStdin`: no keys, paste, mouse or focus reports, and no answers to a program,
      DA or a cursor report). Its pane resizes are local (the grid's size is the engine's);
    - has no touch keyboard (read-only textarea, `inputmode="none"`), no Paste, no program copy
      (OSC 52 dropped, the dashboard is never asked, `copy_supported` never sent), no blinking
      cursor, and no "Scrolling back here needs Lem Engine v0.1.4" note (a viewer has no tag 5);
    - keeps its own selection and Copy, and the history view (tag 6). Over a program that tracks
      the mouse, Shift-drag (Option-drag on a Mac) selects, as for anyone;
    - applies tag 7 as xterm reaches it in the output, so the redraw after it is drawn at it, and
      coalesced: a tag 7 with a later one already received behind it is skipped; a tag 7 that
      arrives within 100 ms of the last is held, with the stream's frames after it, until the
      100 ms are up, and then they go on in order (the engine sends one per 250 ms at most, so
      only a flood, or two bunched by the network, waits, and nothing is reordered); at most 256
      frames are held, and one more sends them all on at once, in order, so a flood of output
      behind a tag 7 holds no more than that in the tab (`SizeHold`); a size
      applies only to the stream it came on, while that stream is open; and the same size again
      changes nothing. A flood of sizes (a hostile engine: 1000 x
      1000 and 2 x 2 in turn) costs a few resizes, not one each, and a size parsed after its
      stream ended (behind a backlog) never resizes the next connection's grid, which a control
      connection would send on as its tag 4. A view keeps 1000 lines of xterm scrollback
      (5000 otherwise), as each resize reflows it. A frame back from a view to control takes its
      usual font again;
    - shows an OSC 8 link's target as the pointer is over it, and on a click asks first: "Open
      <target>?", the whole target as text, with Cancel and Open; Open opens it (http and https
      only, `noopener,noreferrer`, as for anyone). The text of a link is the program's and need not
      be its target; a viewer's terminal is someone else's.

    **What the dashboard passes to a view frame:** on the frame's `offer` for that connection,
    exactly `mode: "view"`: `{v:1, t:'offer', cid, sdp, ice_servers, transport, mode:'view'}`,
    when the guest's `connection.create.response` says `mode: "view"` (a "Can view" share). For
    the owner and for a guest's control permit, `mode` is absent (`"control"` is not a value: it
    is refused like any other). `init` is unchanged: `copy_off: true` as for any guest (the frame
    turns copies off itself in view anyway). An app frame offered `mode` makes no connection: it
    posts `state` `failed` for the cid.

    | `offer.mode` | engine, session | permit | what happens |
    |---|---|---|---|
    | `"view"` | this release, version 2 | `terminal.view` or `terminal.attach` | a view: read-only, at the window's size, following it |
    | `"view"` | before sharing, or a version-1 session | any | the SYN is refused (`not_found`, item 15): the frame shows "[session ended]" and sends nothing |
    | absent | any | `terminal.view` | the engine refuses the control SYN (`not_found`): "[session ended]" |
    | absent | any | `terminal.attach` | a control attachment, as before |
    | anything else (`"control"`, `"View"`, `""`, `true`) | any | any | the schema refuses the `offer` (`lem-wire-frame.js`: an unknown enum value), so the frame never applies it: no peer connection and no answer, and the dashboard's attempt fails as for an offer never answered. It fails closed |
    | `"view"` to an app frame | any | any | no connection; `state` `failed` |

    **What a view frame tells the dashboard** (display only; D's tab: "View only", "Sized to
    <owner>'s window"):
    - `{v:1, t:'view_size', cid, cols, rows}`, on the view SYN reply and on each tag 7, after the
      grid takes the size. `cols` and `rows` are integers in 2..1000: a tag 7 outside the rules
      makes none (`sizeMessage`), and the message is checked again as it is built
      (`viewSizeMessage`);
    - `{v:1, t:'stream_end', cid, reason}`, once per view stream: `refused` when the engine reset it
      before its SYN reply (an engine from before sharing, a version-1 session, a permit that
      does not view), `ended` when it ended after (a FIN, or a reset: the view guard of item 17,
      the owner, the terminal gone).

    `cid` is the connection's, from D's own offer. Nothing the engine or the pane says crosses:
    no reset message, no output, no title. What the engine printed stays in the terminal. A
    hostile engine can choose only which of these numbers and reasons D sees, within those rules
    (`view.spec.ts`: out-of-range and malformed tag 7s, a reset and a FIN with markup in their
    words; mutations `term-view-size-bounds` and `term-view-end-words`). `view_size` feeds
    nothing the frame sends upstream (the grid's size is the engine's; nothing in the frame reads
    the message back). `stream_end` cannot be made into a storm: the frame opens a stream only on
    a new connection (the dashboard's offer), never on a reset or a FIN, so a stream ends once and
    says so once; what D does then is D's, and a reconnect is the user's.

    The frame channel is not versioned (its `v` is 1, and the frame and the dashboard are one
    build, checked by `ready`'s build), so `mode` carries no `since`; an older frame refuses an
    `offer` with `mode` as an unknown member, and never sees one from its own build.
    Tests: `internal/control/web/test/view.test.mjs` (the mode, the one tag, the tag 7 vectors,
    the SYN size, the font fit), `lem-frame.test.mjs` (an offer's mode reaches the session; any
    other value is no connection; an app frame offered a view connects not),
    `web/tests-runtime/tests/specs/view.spec.ts` against the fakes
    (typing, paste, clicks, the wheel, a program's DA, cursor, focus and mouse requests, OSC 52,
    pane resizes and tag 7: nothing upstream but tag 6, the grid whole and centred at the
    engine's size), with the mutations `term-view-send`, `term-view-input`, `term-view-answers`,
    `term-view-syn`, `term-view-copy`, `frame-view-offer`, `term-view-size-bounds`,
    `term-view-end-words`, `term-view-size-flood`, `term-view-size-stale` and
    `term-view-link-ask`, each of which a `[secure]` assertion catches.

## 17. Implementation notes: phase 1, the control plane (2026-12-04)

Branch `feat/sharing-2c-cp-shares`. No decision above changes. Where the text allowed two
readings, the code takes the stricter one; each is listed here. The API for the dashboard is
[`docs/design/sharing-api.md`](../design/sharing-api.md).

1. **Off means absent.** With `sharing.enabled` off (the default) the CP offers engines control
   version 1 only, mounts none of the sharing routes (each answers as an unknown `/v1/` path),
   refuses a connection naming a share with the uniform `not_found`, and runs no share sweep.
   Turning sharing off ends no share in the database (`sharing_off` is unused in phase 1), but it
   is a kill switch all the same: no guest permit is minted, every guest connection fails its
   next lease check, and an engine at version 1 refuses every guest permit (§16 item 15).
2. **Sharing on needs a plans block chosen on purpose, and an abuse contact.** The bundle's `LEM_SHARING=on` needs
   `LEM_PLANS` exactly `free` or `unlimited` and `LEM_ABUSE_CONTACT` set (`lem-render`,
   `lem-up`); `lem-control` refuses `sharing.enabled` with no plans block, naming the two, or with
   no `abuse_contact`. A report a limit turns away (`POST /v1/reports`, `rate_limited`) carries
   the contact in the problem body (`contact`, optional, present on that refusal only).
   `GET /v1/me` carries `sharing: true` when sharing is on (absent when off), so the dashboard
   need not probe a sharing route. A `limit_reached` from a sharing route names the limit
   (`limit`: the entitlements' key, or `guest_connections_per_person`).
3. **Confirm, in order:** the owner check (anyone else `not_found`, before anything that would
   tell a share exists), a fresh step-up **always** (`reauth_required`, for "Can view" too), the
   share `accepted` with its invitation unexpired and the grantee's account active (else
   `conflict`), the owner's active-shares limit (`limit_reached`, counted here, not at
   invitation), then the engine: offline `unavailable` (503, the schema's, rather than a 409),
   version 1 `engine_outdated`. The confirm's body is what the owner's screen showed
   (`grantee_id`, `role`, `lifetime`): the share as read must have exactly those terms, else
   `conflict` before any permit is minted, and the `share.grant` document is built from that
   same read; `Activate` compares the terms again in its own transaction, so a change between
   the engine's grant and the activation is refused too (and the grant revoked). The CP mints
   the `share.grant` operation permit itself, over a document built from the stored share
   (never from a page), sends it, and waits up to 15 s.
   Only a `succeeded` result activates the share, with `granted_at` the time of the answer and
   `not_after` exactly the value the engine was sent (CP now plus the lifetime, to the second).
   Each attempt has a fresh operation key and the same grant ID, so a retry after `unavailable`
   is a renewal on the engine. The engine's `not_found` (no such terminal) ends the share as
   `resource_gone`; `unavailable`, `busy`, `interrupted` and `state_unavailable` are
   `unavailable`; any other refusal is `conflict`. A page cannot have `share.grant` sent through
   `POST /v1/operations`: it is not one of that route's kinds.
4. **The confirm race.** One confirm per share at a time: a second while the first waits for
   the engine is `conflict` (a retry after a timeout is a new confirm, and renews the grant).
   While a confirm is in flight (15 s, plus 2 minutes after a timeout) the share is held:
   reconciliation neither revokes its grant as unknown nor marks it lost. If the engine granted
   but the share could not be activated, the share is read again: active on the same terms
   (another confirm won), the grant is the share's and stays; on a refusal (`conflict`, a bad or
   missing share: revoked meanwhile, its terms changed) the grant is revoked at once. Once the
   engine granted, activation and that read run without the request's context (bounded at 10 s
   of their own), so a page closed at that moment still records the grant. A database or context
   error is no refusal: the grant stays, the share is held 2 more minutes, and the owner gets
   `unavailable`; a retry renews the grant and activates the share, and without one
   the share sweep revokes the grant when the hold ends (any hold: a confirm without a result
   too), rather than waiting for the engine's next snapshot; a share active by then keeps it. A confirm abandoned while it waits for
   the engine revokes its operation permit, as a timeout does, and keeps the hold.
5. **Reconciliation** runs on every snapshot of a version-2 session before its ack: every grant
   the engine lists that is not active on the CP, or is active with another grantee, terminal or
   role, is revoked (`policy.revoke` grants); an active share the engine does not list is ended
   `lost_on_machine` (no revocation pending), except within 10 s of `granted_at`, while held, or
   from a snapshot older than the stored view; a share pending revocation that the engine no
   longer lists is done. On attach, before `extendLeases` and before the session is routable,
   every grant pending revocation for the machine is sent. Guest connections to a machine are
   refused `unavailable` until the session's first snapshot is reconciled.
6. **Owner revoke of an accepted share declines it** (the schema's "an accepted one declined");
   revoke and leave of a share already ended answer `204` as the first time.
7. **Invitations.** Exactly one of `token` and `share_id`. By ID only with the binding: an
   invitation bound to the user's trusted verified email; a link invitation needs its link.
   `invitation_mismatch` also for an unverified address, an address verified by an issuer not
   trusted for email, and the owner. **Every refusal counts** toward S-09's 10 in 10 minutes,
   mismatches included, and the limit is checked before the token is looked at. Lookup is a
   read with the same proof as accept. Refusals are audited (`share.invitation_refused`, the
   user as actor, reason `<refusal>=<count>`), at most twice per user per window: the window's
   first refusal and the one that reaches the limit, so the audit table cannot be flooded.
8. **Disabled accounts** (found by the 5 s sweep, and at once by every lease check): the owner's
   pending and active shares end `owner_disabled` with their grants revoked on the engines;
   every end is final, so enabling the owner again restores nothing (the stricter reading of
   §6.5's "suspended"). A disabled grantee's shares are revoked, with the reason in the audit
   event. A removed machine's shares end `machine_removed`.
9. **Guest connections.** Everything the grantee may not know (no share, another terminal, any
   state but active, expired, the owner disabled, an engine at version 1) is the uniform
   `not_found`; the machine offline or not yet reconciled is `unavailable`. "Can type" needs the
   session's last sign-in or step-up within 12 h (`reauth_required`), checked at mint and again
   on every lease extension (the connection closes at 12 h). The guest-connection limit is the
   owner's, per terminal, counting every grantee's connections that are open, and those created
   in the last 10 s and not yet opened (a connection never opened stops holding a place); it is
   checked again at `connection.open`, among the open ones, so connections created after the
   grace cannot all be opened past it. Within it one grantee holds at most 2 (the engine's 2
   attachments per person), counted and checked again the same way, so one grantee cannot use
   up the terminal's limit. The connection is recorded, and only then the share read
   again (as the session is): a revocation that landed between the decision and the record,
   which found no connection to close, refuses it. The relay allowance charged is the grantee's
   own. The permit's `ten` is the machine's tenant (the engine admits a guest only
   under its owner's tenant), `sub` the grantee, `grt` the share, `act` `terminal.view` or
   `terminal.attach`; the response's `mode` says which stream to open.
10. **Lease conditions** for a guest connection, on every extension: the share active and
    unexpired for this grantee, owner and machine; owner and grantee active; the grantee's
    session live, and for "Can type" authenticated within 12 h; sharing on; the machine's engine
    at version 2 (when connected).
11. **Presence** is kept in memory per engine session from `attached_by` and dropped when the
    session ends; names are the CP's (`Unnamed account` when it has none), never the engine's,
    and only for the machine's owner and the grantees of active, unexpired shares of that
    terminal: any other `sub` the engine reports is an entry with no `user_id` and no name.
    Participants see each other (§14 item 7, §2 item 6): a grantee's presence names the owner and
    every other grantee of the shared terminal.
12. **What each party sees of the other.** An email is shown only if a provider trusted for
    email verified it (the rule invitations are matched by; an `email_verified` claim from
    another provider is not shown). Once a share is final neither party sees the other's email;
    30 days after it ended (`ScrubInviteEmails`' retention) the owner sees only the grantee's ID.
    Declining a link records the decliner as grantee, so the owner sees their name meanwhile.
13. **Shared with me** shows the newest 20 invitations addressed to the user, at most 3 from any
    one owner, so one owner cannot crowd out the others, and says how many there are in all
    (`invitations_total`).
14. **Report holds** (`lem-control admin hold-report`) are audited (`report.held`, reason
    `on=<id>` or `off=<id>`) in the transaction that changes them. A csam report is held only by
    its own reporter's and network's daily csam limits: two colluding parties who exhaust
    theirs leave a third party's csam report about either stored whole (tested). Colluders on the
    honest reporter's own /24 or /48 share its network limit; that is the network limit's
    purpose, and the abuse mailbox remains.
15. **Reports** name the other party as subject: the owner reporting names the grantee, the
    grantee or an addressed invitee names the owner. Who may report is the intake's grant check.
    **A link invitation is reported with its link** (2026-12-05, a review finding: whoever
    opened one is no party until they accept or decline, yet a link is what a scam sends and
    the page offers "Report and decline"). `report.create.request` takes an optional `token`,
    the link's, as `invitation.request` does; it makes the signed-in user a party while the
    invitation is `invited` and unexpired and they could accept with that link (item 7's
    proof: never the owner; a bound invitation only for its address), and then the report names
    the owner. The link is compared with the stored hash in constant time, after the reporter's
    and network's report limits are charged, as any grant check. A link that proves nothing is
    the uniform `not_found` and counts toward S-09's 10 refused attempts, and past them a report
    with a link is `rate_limited` (with the abuse contact) before the link is looked at, so the
    report route probes links no faster than lookup. The report holds the reporter, the owner
    and the share, never the link, and does not spend it: the page declines separately, since
    a decline is the invitee's own transition with its own refusals, a report a limit turns away
    must leave the link usable, and declining first already makes the decliner the grantee, who
    reports without the link. The csam rules are unchanged (a refused csam report charges no
    csam limit).
16. **Not built in phase 1:** blocking (S-14's third case), notices of share events, renewal,
    the email channel, the per-owner program-copy prompt (S-19), admin share counts, app sharing.
17. **Follow-ups:**
    - engine-to-frame resize for viewers (a new stream tag), so a viewer's view follows the
      owner's window size. *Done 2026-12-05:* terminal tag 7, §16 item 18, and the frame's view
      mode, §16 item 19;
    - admin share counts per user on the admin pages (needs the admin API and its pages);
    - an end-to-end probe with a third user for the flows above, then the dashboard screens.

## 18. An invitation by email gives access on acceptance (owner decision, 2026-12-06)

**Decision.** When the owner invites by email, the invitee's acceptance makes the share active,
with no confirm by the owner. A link invitation keeps the confirm exactly as before. This
supersedes §14 item 1 for invitations bound to an address, and §8.1's confirm step for them.

1. **Who may accept.** Unchanged (§5.3, `invitationProof` in `internal/cp/store/shares.go`): a
   signed-in account, not the owner, whose email is verified at a provider marked
   `email_verified_trusted`, and equal to the bound address after `NormalizeEmail` (lower case;
   whitespace refused). Case is the same address; a `+tag`, a look-alike character, a trailing
   dot or space is another one and is refused (`invitation_mismatch` with the link, `not_found`
   by ID). An unverified email, or one from an untrusted provider, is refused.
   **Access at once only for the address's one account** (owner decision, 2026-12-06, after the
   review of #215): when more than one active Lem user holds the address (two trusted providers,
   or an old account kept on it), "that address's account" is ambiguous. The acceptance then
   stands, gives nothing, and the share waits as `accepted` for the owner's confirm, which shows
   the name, address and provider (item 4). The count is made before the grant and again inside
   the activation's write transaction (`ActivateOnAccept`, `_txlock=immediate`), so a second
   account that appears while the grant is on its way refuses the activation, and the engine's
   grant is revoked at once. **Accepted residual:** the address compared is the one stored at
   the grantee's last full sign-in (a step-up does not refresh it). If the provider moved the
   address to someone else, the old holder's live session can still accept for up to the
   session's absolute life, 30 days, and is given access at once if no other Lem account holds
   the address yet. No "last sign-in older than N hours" fallback is added: the owner chose to
   accept this residual together with the rule above.
2. **The owner's yes moves to the invitation.** Making any invitation by email (Can view or Can
   type) needs the owner's fresh step-up (the confirm's rule, `h.fresh`, ADR-0007 §3.3), and the
   dialog shows "Can type"'s warning (§7.1) before it is sent. The invitation records the
   owner's session it was made in (`shares.invite_sid`, migration 15; NULL for a link). It is
   read once, at the acceptance, and cleared when the share leaves `accepted`: on activation,
   by the acceptance or the owner's confirm, and on every end.
   **The longest gap between the owner's presence and access.** The step-up is at most 10
   minutes old (`ReauthWindow`) when the invitation is created. The grant can then be minted
   whenever it is accepted until the invitation expires, 7 days later (`InvitationLifetime`),
   while the inviting session is live. A "Can type" grant then lasts up to 30 days. So typing
   access can exist up to about 37 days after the owner last proved presence. Before this
   change, the gap between the owner's presence and a typing grant was at most 10 minutes (the
   confirm's own step-up).
3. **Access on acceptance runs the confirm's path.** After a successful acceptance the control
   plane runs the same activation as the confirm (`activate` in `internal/cp/live/sharesapi.go`):
   the grantee still active, the owner's MachineOperate, the active-share limit, then
   `grantShare` with its #207 protections (the in-flight mark, the re-read under it, the limit
   counted in the activation's transaction, Stop sharing decided by the current state). The
   `share.grant` permit is minted as the owner under the session that made the invitation, and
   only while that session is live (`auth.SessionPrincipal`: that session, not any of the
   owner's; not revoked, within its idle and absolute expiry; the owner active). The signer's
   checks (§6.2) are unchanged. Audit records the activation as `share.granted` with the owner
   as actor, that session's ID, and the reason `<role>.on_accept` (`terminal.viewer.on_accept`),
   so it is never read as the owner's confirm.
4. **Fallback.** If access cannot be given at acceptance (the owner signed out of that session
   or everywhere, the session expired, the owner disabled, another account holds the address,
   the engine offline, a limit reached), the acceptance stands and the share waits in `accepted`
   for the owner's confirm, as every share did before. Nothing retries by itself. If the engine
   answers `not_found` (the terminal or machine is gone), the share ends as `resource_gone`,
   as a confirm's would. An invitation cancelled or expired before acceptance never becomes
   active.
5. **What the owner sees: told, reliably.** A share given on its acceptance carries the owner's
   notice (`shares.owner_notice_at`, migration 15; `joined_notice` on the owner's list). Home
   shows "Bob joined build on laptop (Can view)." with Stop sharing and Dismiss, and the nav's
   count includes it, until the owner dismisses it (`POST /v1/shares/{id}/dismiss`) or the
   share ends. The control plane keeps it, so it is there after a reload and on the next visit
   days later. The live note ("accepted and now has access", Manage) still shows while the page
   is open. The share shows active, with who accepted and their provider; the join line on the
   terminal and Stop sharing work as for any share. The risk box for a new or email-less account
   (§8.3) is no longer shown before access for such a share, because there is no confirm; the
   address binding and the invite-time warning take its place. That is the trade-off the owner
   chose.
6. **Trust (§6.6).** A stolen grantee account can now gain access it was invited to without the
   owner seeing it first; the owner is told on Home and can stop it at once. The row "the CP
   database only cannot grant access" was already weaker than stated: sessions are stored as
   unsalted SHA-256 token hashes (`internal/cp/token/token.go`), so a database writer can mint a
   live owner session and ask for a grant; §18 adds no new path, since the grant still needs a
   live owner session. Owner-signed grants (§6.1, LATER) would need the owner's browser to sign
   at invitation time for an email share, a grant bounded by the address rather than by an
   account: a cost to weigh when they are built.
   **Other accepted residuals.** The acceptance's answer (`active` or `accepted`) and how long it
   takes tell the invitee whether the owner's machine is online or the owner signed out: minor,
   as the invitee is the person the owner named. The address comparison is Go's
   `strings.ToLower`, not a security-grade fold: a special lower-casing (U+212A KELVIN SIGN to
   `k`) maps two strings to one, which a trusted provider would have to verify inside the
   victim's mail domain to exploit. Both predate or sit beside this change and are left as they
   are.
7. **Wire.** `share_item` gains `addressed` (either side: the invitation is bound to an address
   under a kept session, so its acceptance gives access unless another account holds the
   address; false once the share left `accepted`, and for invitations made before migration 15)
   and `joined_notice` (the owner's only). `share.dismiss.request` (`POST
   /v1/shares/{share_id}/dismiss`, 204; 404 when there is no notice of the caller's).
   `share.create.request` answers 401 `reauth_required` for any invitation with an `email`. The
   engine is unchanged.
8. **Tests.** `internal/cp/live/sharing_email_test.go` (each control planted and seen to fail
   without it: the inviting session and not any session, disabled and expired owners, one
   holder of the address and the race with a second, the notice), `internal/cp/store/
   shares_invite_sid_test.go`, `internal/cp/auth/session_principal_test.go`, the probe's
   `email-access` step, and `e2e/tests/specs/sharing.spec.ts` (the email flow with the Home
   notice, and a link invitation through Review and Give access).

## Appendix A. Sources (read 2026-12-04)

Read on 2026-12-04 by this ADR's research. Vendor documentation describes current versions;
Teleport's docs were read at v20.

**Authorization models and tooling**

- **[P1]** Pang et al., "Zanzibar: Google's Consistent, Global Authorization System", USENIX ATC
  2019. https://www.usenix.org/conference/atc19/presentation/pang ·
  https://www.usenix.org/system/files/atc19-pang.pdf
- **[P2]** OpenFGA. https://www.cncf.io/projects/openfga/ · https://github.com/openfga/openfga ·
  https://github.com/openfga/openfga/releases ·
  https://openfga.dev/docs/getting-started/setup-openfga/configure-openfga ·
  https://pkg.go.dev/github.com/openfga/openfga/pkg/server
- **[P3]** SpiceDB. https://github.com/authzed/spicedb ·
  https://authzed.com/docs/spicedb/concepts/datastores
- **[P4]** Ory Keto. https://github.com/ory/keto
- **[P5]** Permify. https://github.com/Permify/permify ·
  https://fusionauth.io/permify-docs/setting-up/configuration
- **[P6]** Cedar. https://github.com/cedar-policy/cedar · https://github.com/cedar-policy/cedar-go ·
  https://www.cncf.io/projects/cedar/ · Cutler et al., "Cedar: A New Language for Expressive,
  Fast, Safe, and Analyzable Authorization", https://arxiv.org/abs/2403.04651 ·
  https://arxiv.org/pdf/2407.01688 · https://aws.amazon.com/verified-permissions/
- **[P7]** Open Policy Agent. https://www.cncf.io/projects/open-policy-agent-opa/ ·
  https://github.com/open-policy-agent/opa ·
  https://openpolicyagent.org/blog/note-from-teemu-tim-and-torin-to-the-open-policy-agent-community-2dbbfe494371
- **[P8]** Casbin. https://github.com/casbin/casbin · https://incubator.apache.org/clutch/casbin.html
- **[P9]** Birgisson et al., "Macaroons: Cookies with Contextual Caveats for Decentralized
  Authorization in the Cloud", NDSS 2014. https://research.google.com/pubs/archive/41892.pdf ·
  Biscuit: https://doc.biscuitsec.org/reference/specifications.html ·
  https://github.com/eclipse-biscuit/biscuit · https://github.com/eclipse-biscuit/biscuit-go
- **[P10]** RFC 8693, OAuth 2.0 Token Exchange. https://www.rfc-editor.org/rfc/rfc8693.html
- **[P11]** RFC 9396, OAuth 2.0 Rich Authorization Requests. https://www.rfc-editor.org/rfc/rfc9396.html
- **[P12]** RFC 9635, GNAP: https://www.rfc-editor.org/rfc/rfc9635.html · UCAN:
  https://github.com/ucan-wg/spec · https://github.com/ucan-wg/go-ucan · SPIFFE:
  https://spiffe.io/docs/latest/spiffe-about/overview/ · https://www.cncf.io/projects/spire/

**Remote access and terminal sharing**

- **[P13]** Tailscale. https://tailscale.com/kb/1084/sharing · https://tailscale.com/kb/1324/grants ·
  https://tailscale.com/kb/1537/grants-app-capabilities · https://tailscale.com/kb/1193/tailscale-ssh ·
  https://tailscale.com/kb/1246/tailscale-ssh-session-recording · https://tailscale.com/kb/1312/serve
- **[P14]** Teleport.
  https://goteleport.com/docs/zero-trust-access/authentication/joining-sessions/ ·
  https://goteleport.com/docs/admin-guides/access-controls/guides/moderated-sessions/ ·
  https://goteleport.com/docs/identity-governance/access-requests/access-request-configuration/ ·
  https://goteleport.com/docs/identity-governance/locking.md ·
  https://goteleport.com/docs/zero-trust-access/authentication/per-session-mfa.md ·
  https://goteleport.com/docs/ver/20.x/reference/architecture/session-recording.md
- **[P27]** tmux manual and source. https://man7.org/linux/man-pages/man1/tmux.1.html ·
  https://man.openbsd.org/tmux.1 · https://github.com/tmux/tmux (`options-table.c`,
  `server-client.c`)
- **[P28]** Zellij. https://zellij.dev/documentation/web-client.html ·
  https://zellij.dev/tutorials/web-client/
- **[P29]** tmate: https://github.com/tmate-io/tmate · https://github.com/tmate-io/tmate-ssh-server ·
  upterm: https://github.com/owenthereal/upterm
- **[P36]** VS Code Live Share security:
  https://learn.microsoft.com/en-us/visualstudio/liveshare/reference/security · Remote Tunnels:
  https://code.visualstudio.com/docs/remote/tunnels
- **[P37]** GitHub Codespaces.
  https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace ·
  https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization/restricting-the-visibility-of-forwarded-ports ·
  https://docs.github.com/en/codespaces/reference/security-in-github-codespaces
- **[P38]** Coder: https://coder.com/docs/user-guides/shared-workspaces.md ·
  https://coder.com/docs/admin/networking/port-forwarding · Gitpod Classic (Ona):
  https://ona.com/docs/classic/user/configure/workspaces/collaboration.md ·
  https://ona.com/docs/classic/user/configure/workspaces/ports.md
- **[P39]** JetBrains Code With Me. https://www.jetbrains.com/help/idea/2025.3/code-with-me.html
- **[P40]** ngrok: https://ngrok.com/docs/traffic-policy/actions/oauth/ · Cloudflare Access:
  https://developers.cloudflare.com/cloudflare-one/policies/access/ ·
  https://developers.cloudflare.com/cloudflare-one/identity/users/session-management/ ·
  https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/ ·
  https://developers.cloudflare.com/cloudflare-one/policies/access/temporary-auth/ · Google IAP:
  https://docs.cloud.google.com/iap/docs/managing-access ·
  https://docs.cloud.google.com/iap/docs/signed-headers-howto ·
  https://docs.cloud.google.com/iap/docs/configuring-reauth
- **[P41]** Chrome Remote Desktop: https://support.google.com/chrome/answer/1649523 · RustDesk:
  https://rustdesk.com/docs/en/self-host/client-configuration/advanced-settings/ · Apache
  Guacamole: https://guacamole.apache.org/doc/gug/administration.html ·
  https://guacamole.apache.org/doc/gug/using-guacamole.html
- **[P42]** ttyd: https://github.com/tsl0922/ttyd · gotty: https://github.com/yudai/gotty · sshx:
  https://github.com/ekzhang/sshx

**Sharing UX**

- **[P30]** Bitwarden. https://bitwarden.com/help/managing-users/ ·
  https://bitwarden.com/help/bitwarden-security-white-paper/ · https://bitwarden.com/help/send-lifespan/
- **[P31]** GitHub.
  https://github.blog/changelog/2020-02-05-self-expiring-repository-and-organization-invitations/ ·
  https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization ·
  https://docs.github.com/en/rest/collaborators/collaborators ·
  https://docs.github.com/en/communities/maintaining-your-safety-on-github/blocking-a-user-from-your-personal-account
- **[P32]** Slack Connect.
  https://slack.com/help/articles/360049769934-Accept-an-invitation-to-join-another-companys-channel ·
  https://docs.slack.dev/reference/methods/conversations.acceptSharedInvite/
- **[P33]** Google Drive. https://support.google.com/drive/answer/2494822 ·
  https://support.google.com/drive/answer/9195194 · https://support.google.com/drive/answer/10613533 ·
  https://workspaceupdates.googleblog.com/2025/11/set-sharing-expirations-files-and-folders.html
- **[P34]** Figma: https://help.figma.com/hc/en-us/articles/360040531773 ·
  https://help.figma.com/hc/en-us/articles/1500008023902 ·
  https://help.figma.com/hc/en-us/articles/4408435431319 · Notion:
  https://www.notion.com/help/sharing-and-permissions
- **[P35]** 1Password. https://support.1password.com/share-items ·
  https://support.1password.com/manage-item-sharing/

**Security guidance and incidents**

- **[P15]** Google, OpenID Connect. https://developers.google.com/identity/openid-connect/openid-connect
- **[P16]** nOAuth: https://descope.com/blog/post/noauth ·
  https://msrc.microsoft.com/blog/2023/06/potential-risk-of-privilege-escalation-in-azure-ad-applications ·
  https://learn.microsoft.com/en-us/entra/identity-platform/migrate-off-email-claim-authorization
- **[P17]** OpenID Connect Core 1.0, §5.1, §5.7. https://openid.net/specs/openid-connect-core-1_0.html
- **[P18]** https://trufflesecurity.com/blog/millions-at-risk-due-to-google-s-oauth-flaw · Sudhodanan
  and Paverd, "Pre-hijacked accounts", USENIX Security 2022:
  https://www.usenix.org/conference/usenixsecurity22/presentation/sudhodanan
- **[P19]** OWASP ASVS 5.0: V8 Authorization
  https://github.com/OWASP/ASVS/blob/master/5.0/en/0x17-V8-Authorization.md · V7 Session Management
  https://github.com/OWASP/ASVS/blob/master/5.0/en/0x16-V7-Session-Management.md · V10 OAuth and
  OIDC https://github.com/OWASP/ASVS/blob/master/5.0/en/0x19-V10-OAuth-and-OIDC.md
- **[P20]** OWASP Top 10:2025, A01 Broken Access Control ("Maintaining its position at #1").
  https://top10.owasp.org/2025/A01_2025-Broken_Access_Control
- **[P21]** OWASP Authorization Cheat Sheet.
  https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- **[P22]** NIST SP 800-207, Zero Trust Architecture:
  https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-207.pdf · SP 800-162 (ABAC):
  https://csrc.nist.gov/pubs/sp/800/162/upd2/final · SP 800-63B-4:
  https://pages.nist.gov/800-63-4/sp800-63b.html
- **[P23]** Hardy, "The Confused Deputy", ACM SIGOPS OSR 22(4), 1988:
  https://css.csail.mit.edu/6.5660/2011/readings/confused-deputy.html · Miller, Yee, Shapiro,
  "Capability Myths Demolished", 2003:
  https://papers.agoric.com/papers/capability-myths-demolished/full-text/
- **[P24]** Google Workspace, spam and phishing through Drive sharing:
  https://knowledge.workspace.google.com/admin/security/help-prevent-drive-spam-and-phishing?hl=en ·
  https://blog.knowbe4.com/google-drive-phishing-attacks · 2017 OAuth worm:
  https://www.proofpoint.com/us/threat-insight/post/google-oauth-worm-leads-proofpoint-discovery
- **[P25]** GitHub invitation and notification abuse:
  https://github.blog/2023-07-18-security-alert-social-engineering-campaign-targets-technology-industry-employees/ ·
  https://www.bleepingcomputer.com/news/security/gitloker-attacks-abuse-github-notifications-to-push-malicious-oauth-apps/ ·
  https://blog.talosintelligence.com/weaponizing-saas-notification-pipelines/
- **[P26]** Microsoft, Storm-1811 and Quick Assist:
  https://www.microsoft.com/en-us/security/blog/2024/05/15/threat-actors-misusing-quick-assist-in-social-engineering-attacks-leading-to-ransomware/ ·
  Midnight Blizzard over Teams:
  https://www.microsoft.com/en-us/security/blog/2023/08/02/midnight-blizzard-conducts-targeted-social-engineering-over-microsoft-teams/

**Not established from sources.** Whether a Google Drive or Figma invitation can be accepted by a
different account than the one invited (undocumented); invitation expiry in Figma and Notion
(undocumented); Chrome Remote Desktop's code lifetime (only third-party guides); terminal sizing
with several Teleport participants (undocumented); whether tmux shows `display-message` text to a
client when `status` is off ([A], a phase 1 check).
