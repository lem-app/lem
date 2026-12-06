# Sharing between Lem users: the control plane's API

Status: built on the control plane (2026-12-04; review fixes 2026-12-05: the confirm body,
presence, `invitations_total`, §2, §3, §5, §6; then `limit` on `limit_reached`, `sharing` on
`GET /v1/me`, 2 guest connections per person), behind `sharing.enabled` (the bundle's
`LEM_SHARING=on`). For the dashboard: what each call takes, answers and refuses, and the flows
the screens of [`sharing.md`](sharing.md) drive. The rules and their reasons are
[ADR-0010](../adr/0010-sharing-between-users.md) (phase 1: one terminal shared with one named
Lem user, "Can view" or "Can type"); the exact shapes are the generated wire catalogue,
[`docs/protocol/messages.md`](../protocol/messages.md) (`share_item`, `share.*`,
`invitation.request`, `presence.response`, `report.create.*`). ADR-0010 §17 lists what the code
decided where the ADR left a choice.

## 1. Before anything

- **Sharing off** (the default): every route below, and a connection naming a share, is the
  uniform `404 not_found` an unknown `/v1/` path gets. `GET /v1/me` says which: `sharing: true`
  when sharing is on, the member absent when it is off (no sharing UI at all). No probe is
  needed.
- Every route is a cookie route like the rest of `/v1/`: the session cookie, the exact `Origin`
  on unsafe methods, and `Lem-User` (the page's user) on every call: a page built for another
  user gets `403 user_mismatch` and must reload.
- **Errors** are `application/problem+json` with `code`. Everything the caller may not see (not
  theirs, not existing, the wrong state for them) is the uniform `not_found`, byte for byte as a
  share that does not exist. `reauth_required` (401) means: send the user through step-up
  (`/auth/step-up?return_to=…`), then retry the same call.
- **Escape everything.** Names, emails, machine aliases, terminal labels and provider names come
  from identity providers and other users. The control plane sanitises them (control, bidi and
  format characters removed, lengths capped), but the dashboard renders each one as text only:
  a React text node, never `dangerouslySetInnerHTML`, never into a URL, style or attribute
  without encoding, never as Markdown. A name may look like an email, a URL or a sentence.
- Times are Unix milliseconds, control-plane time. `lifetime` is seconds.

## 2. The share item

`share_item` is one share as its owner or its grantee sees it: `id` (`shr_…`), `machine_id`,
`machine_alias?`, `resource` (`trm_…`), `resource_label?` (the terminal's label as its engine
last reported), `role` (`terminal.viewer` = **Can view**, `terminal.typist` = **Can type**),
`state`, `lifetime`, `created_at`, `invite_expires_at`, `email?` (the address the invitation is
bound to; the owner's view only), `owner_id`, `owner_name`, `owner_email?`, `owner_provider`,
`grantee_*` (once someone accepted or declined: id, name, verified email, provider,
`grantee_since`, when that account was created), `not_after?` (when access ends, once active),
`ended_at?`, `end_reason?`.

What each side sees of the other:

- **Emails** (`owner_email`, `grantee_email`) only when a provider trusted for email verified
  them (the same rule invitations are matched by). An account at a provider that is not trusted
  for email shows a name and provider, and no email, even if that provider says "verified".
- **Once a share is final** (any state below but `invited`, `accepted`, `active`) the other
  party's email is gone from both views: the owner sees no `grantee_email`, the grantee no
  `owner_email`.
- **30 days after a share ended** the owner sees only `grantee_id` of it: no `grantee_name`,
  `grantee_provider` or `grantee_since`. Show "a former participant".
- **Declining shows your name.** Whoever declines a link invitation is recorded as its grantee,
  so the owner sees the decliner's name and provider (no email) for 30 days. The decline page
  must say so ("Alice will see that you declined, and your name").

| `state` | Meaning | Owner sees | Grantee sees |
|---|---|---|---|
| `invited` | link or email invitation, unaccepted (7 days) | Invitation, Cancel | (email-bound: in Shared with me, Accept / Decline) |
| `accepted` | someone accepted; waiting for the owner | **Confirm** (shows who: name, verified email, provider, account age), Decline | "Waiting for Alice to confirm", Leave |
| `active` | access granted; the engine holds the grant | Stop sharing; presence | Open; Leave |
| `declined`, `cancelled`, `invite_expired` | never granted | history | history (14 days) |
| `revoked`, `left`, `expired` | access ended | history | "Your access ended" (14 days) |
| `ended` | ended by the system: `end_reason` | history with the reason | same |

`end_reason`: `resource_gone` (the terminal no longer exists on the machine), `machine_removed`,
`lost_on_machine` (the machine no longer had the grant: a reinstall, lost state), `owner_disabled`,
`grantee_disabled` (the operator disabled an account), `sharing_off` (not used in phase 1).

## 3. Endpoints

| Call | Who | Answers | Refusals |
|---|---|---|---|
| `POST /v1/shares` `{machine_id, resource, role, lifetime?, email?}` | owner | `201 share.create.response {share, token}` | `404` machine not theirs, terminal not in the machine's reported inventory; `401 reauth_required` for Can type, or any invitation with an `email`, without a step-up in the last 10 min (ADR-0010 §18); `429 limit_reached` with `limit` `invitations_per_day`, `invitations_pending` or `people_per_resource`; `400` bad lifetime (Can type at most 30 days, Can view 90; default 24 h and 7 days) or email |
| `GET /v1/shares` | owner | `200 share.list.response` every share they made, newest first (500) | — |
| `POST /v1/shares/{id}/confirm` `{grantee_id, role, lifetime}` | owner | `200 share.response`, the share `active` | `404` not theirs; `401 reauth_required` **always** without a step-up in the last 10 min; `409 conflict` not `accepted` (or its invitation expired, or the grantee's account is disabled, or the engine refused), **or the share is no longer what the body names**, or another confirm of the same share is still waiting for the engine; `429 limit_reached` with `limit` `shares` (active shares); `409 engine_outdated` (the machine's engine does not speak sharing: "update Lem Engine"); `503 unavailable` (machine offline, no answer within 15 s, the request abandoned while waiting, or the engine granted and recording it failed: retry is safe, and renews the grant); `400` a body missing a member or with another one |
| `POST /v1/shares/{id}/revoke` (empty) | owner | `204` | `404` not theirs. Invitation → cancelled, accepted → declined, active → revoked (**Stop sharing**). Idempotent |
| `POST /v1/shares/{id}/dismiss` (empty) | owner | `204` | `404` not theirs, or no notice to dismiss. Clears `joined_notice`, the owner's notice of a share given on its acceptance (ADR-0010 §18 item 5); the share is unchanged |
| `POST /v1/shares/{id}/leave` (empty) | grantee | `204` | `404` not theirs. Accepted → declined, active → left (**Leave**). Idempotent |
| `POST /v1/invitations/lookup` `{token}` or `{share_id}` | invitee | `200 share.response` | see below |
| `POST /v1/invitations/accept` `{token}` or `{share_id}` | invitee | `200 share.response`: `active` for an invitation by email when access could be given at once (ADR-0010 §18), else `accepted` | see below |
| `POST /v1/invitations/decline` `{token}` or `{share_id}` | invitee | `204` | see below |
| `GET /v1/shared` | anyone | `200 shared.list.response {shares, invitations_total}`: shares granted to them or accepted by them, those ended in the last 14 days, and invitations addressed to their verified email (the newest 20, at most 3 from any one owner); `invitations_total` counts all those invitations, shown or not | — |
| `GET /v1/machines/{id}/presence` | owner | `200 presence.response`, every terminal | `404` |
| `GET /v1/shared/{id}/presence` | grantee of an active share | `200 presence.response`, the shared terminal only | `404` |
| `POST /v1/reports` `{share_id, reason, text?, token?}` | owner, grantee, addressed invitee; with `token`, the holder of a link invitation | `201 {id}` | `404` not a party, or a `token` that proves nothing; `429 rate_limited` with `contact`; `400` |
| `POST /v1/connections` `{…, share_id}` | grantee | `201 connection.create.response` with `mode` | §5 |

**The confirm body** is what the confirm screen showed, copied from the `share_item` it rendered:
`grantee_id`, `role` and `lifetime` (seconds), all three required. The control plane compares
them with the share before it sends anything to the engine, and again when it records the
grant; any difference is `409 conflict` and nothing is granted. On `conflict`, reload the list
and show the share as it now is: never retry with the new values without showing them.

**Invitations** take exactly one of `token` (the link's, base64url of 32 bytes) or `share_id`
(only for an invitation addressed to the user's email; a link invitation needs its link).
Refusals: `404 not_found` (unknown, already used, expired), `403 invitation_mismatch` (bound to
another address; or the user's address is not verified by a provider trusted for email; or the
user is the owner), `429 rate_limited` (10 refused attempts in 10 minutes: every further attempt
is refused for a while, even with a valid link), `400` (both or neither). Accepting an invitation
by link grants nothing: the owner confirms. Accepting one bound to the user's email gives access
at once, by the confirm's path under the owner's session that made the invitation; if that cannot
be done (the session ended, the engine offline, a limit, or another active account holds the
address too), the share waits `accepted` for the owner's confirm (ADR-0010 §18).
`share_item.addressed` says, before acceptance, that it will be tried. A share given this way
carries `joined_notice` on the owner's list until the owner dismisses it. Refusals are audited for the operator (`share.invitation_refused`,
at most two events per user per 10 minutes).

**The link** is the dashboard's to build from the `token`, which it gets once, at creation (the
control plane keeps only a hash). Put the token in the URL fragment, so it reaches no server log,
and drop it from the address bar once read.

## 4. Flows

1. **Share.** Share dialog → `POST /v1/shares` (Can type, or by email: step-up first if
   `reauth_required`).
   Show the link once, with Copy. An email invitation also appears in the invitee's Shared with
   me if they sign in with that verified address.
2. **Accept.** The invitee opens the link → sign in if needed → `lookup {token}` → show who
   shares what, with which role → Accept (`accept {token}`) or Decline. Then "Waiting for Alice
   to confirm", or, for an invitation by email, access at once (ADR-0010 §18). **Report and decline** (an invitation they did not expect): `POST /v1/reports
   {share_id, reason, text?, token}` with the link's `token`, then `decline {token}`; the report
   does not spend the link (§7).
3. **Confirm.** The owner's Sharing list shows the accepted share with the account that accepted
   it (name, verified email, provider, account age: check it is the person meant). Confirm →
   step-up → `confirm {grantee_id, role, lifetime}` with the values of the row on screen.
   `active` on success. `conflict`: reload; the share changed or was confirmed meanwhile.
   `engine_outdated`: say the machine needs an update. `unavailable`: "laptop is offline" or
   "didn't answer"; offer Retry (the same body). Disable the Confirm button while a confirm is in
   flight: a second one is `conflict`.
4. **Use.** Shared with me lists the active share → open it in a workspace tab with a guest
   connection (§5).
5. **End.** Owner: Stop sharing (`revoke`). Grantee: Leave. Either way open connections close
   within seconds (`connection.closed` reason `revoked` on the signaling socket).

Poll `GET /v1/shares` and `GET /v1/shared` while those pages are open (every 10 s is enough);
there is no push for share changes in phase 1.

## 5. The guest connection

`POST /v1/connections` with the usual `{user_id, machine_id, resource, fp_b, transport}` plus
`share_id`. The decision is the grantee's: an active, unexpired share of this terminal to this
user, whose owner and machine are active. Refusals:

- `404 not_found` for everything the grantee may not know (no such share, another terminal,
  ended, the owner disabled, an engine that does not speak sharing): identical to a terminal that
  does not exist.
- `503 unavailable`: the machine is offline, or has just reconnected and its grants are being
  checked (a second or two).
- `401 reauth_required`: Can type needs a session signed in or stepped up within 12 hours.
- `429 limit_reached`, `limit` `guest_connections_per_person`: the grantee already holds 2
  connections to this terminal (the engine's 2 attachments per person). `limit`
  `guest_connections`: the owner's guest connections on this terminal are used up. For both, a
  place is held by a connection that is open, or was created in the last 10 seconds and not yet
  opened (`connection.open`); one never opened stops counting after that. Open the connection at
  once: `connection.open` of a guest connection when the opened ones already fill either limit
  is refused (`connection.error`, `rejected`).
- `429 rate_limited`, `relay_exhausted` as for the owner's.

The response's **`mode`** is `view` (Can view) or `control` (Can type). The frame must open the
terminal stream with exactly that mode: SYN `{"type":"terminal","resource":…,"mode":"view",…}`;
the engine refuses any other. The dashboard tells the frame on that connection's `offer`:
`mode: "view"` for `view`, nothing for `control` (ADR-0010 §16 item 19). In **view** mode:

- the engine opens the attachment at the window's own size and the SYN reply carries it
  (`"cols","rows"`): **draw at that size** (scale or letterbox, never resize the terminal);
- a viewer **never sends resize** (tag 4), stdin (tag 0) or scroll (tag 5): the engine drops them
  anyway; history (tag 6) works;
- when the window's size changes while viewing, the engine resizes the view itself and sends the
  frame terminal tag 7 (`cols`, `rows`); the frame draws at the new size and sends nothing back
  (ADR-0010 §16 item 18);
- the frame tells the dashboard, for display only, `view_size` `{cid, cols, rows}` (on the SYN
  reply and each tag 7) and, once, `stream_end` `{cid, reason}` with `reason` `refused` (reset
  before the SYN reply) or `ended` (after). Numbers and that enum only; none of the engine's words
  (ADR-0010 §16 item 19).

Program copies (OSC 52) are off for every guest attachment, and the owner's are paused while a
typist is attached, and for 3 s after the last one leaves (ADR-0010 §16 item 5). When a guest
attaches, every other client of that terminal sees a tmux status line such as `Lem: "Bob" joined (viewing)` or `(can type)`; the
engine quotes the name, reduces it to letters, digits, combining marks, space and
`. , ' " - _ ( ) @ + & : ! ? /` (dropping the name's own `"`), cuts it at 40 characters, and
shows `Someone` for no name or one with no letter or digit (ADR-0010 §16 item 9). On tmux 3.2a,
which has no `display-message -c`, no line is shown at all; presence is the only notice. What the dashboard shows
as the name may therefore be longer than what tmux shows.

## 6. Presence

`presence.response {online, attached_by: [{resource, user_id?, mode, name?}]}`: who is attached
now and how (`control` or `view`), the owner included, as the engine last reported it (it
reports every attach and detach within about a second). `online` false (and nobody) when the
machine is offline or its engine does not speak sharing. Poll every 2 s while a terminal tab is
visible, to show "Bob is viewing" (S-18). `name` is the control plane's name for that user:
escape it.

Only the machine's owner and the grantees of active shares of that terminal are named. Any other
attachment the engine reports comes **without `user_id` and `name`**: show it as "Someone (not
recognised)", never guess a name. Participants see each other (ADR-0010 §14 item 7): a
grantee's presence (`GET /v1/shared/{id}/presence`, the shared terminal only) names the owner,
themself and every other grantee of that terminal. The accept page should say so ("Alice and
anyone else on this terminal will see your name and that you are connected").

## 7. Reports

Report (ADR-0010 §9) from a share's row: `POST /v1/reports {share_id, reason, text?}`, reason one
of `phishing`, `malware`, `csam`, `copyright`, `spam`, `impersonation`, `harassment`, `other`;
`text` at most 4000 characters, kept as written. The report names the other party; the operator
reads it. `404` when the user is not a party; `429 rate_limited` past the intake's limits, with
`contact`, the deployment's abuse mailbox, in the problem body: show "Write to <contact> instead"
(escaped, as a `mailto:` link built with encoding).

**From the invitation page.** Whoever opened a link invitation is no party to it until they
accept or decline, so the page's "Report and decline" sends the link's `token` with the report
(as `lookup` takes it: base64url of 32 bytes). It is proof of standing while the invitation is
`invited` and unexpired and the user could accept it with that link (not its owner; for an
invitation bound to an address, only that address). Anything else (a wrong, spent, expired or
cancelled link, another invitation's) is the same `404` as a share that does not exist, and
counts as a refused invitation attempt (§3, **Invitations**): with a `token`, `429 rate_limited`
(with `contact`) also comes after 10 refused attempts in 10 minutes, before the link is looked
at. The report records the reporter, the owner and the share, never the token, and does not
spend the link: send `decline {token}` after it. Reporting first keeps the order simple; a
report after the decline needs no token, since declining records the decliner as the grantee.

## 8. Limits

The plan's limits (ADR-0011 §10.1; free on the hosted service): 20 invitations a day, 20 pending
(invited or accepted), 25 active shares, 10 people per terminal (invited or holding it), 8 guest
connections per terminal (open ones, and unopened ones for their first 10 s; §5), of which one
grantee holds at most 2. Each refusal is `429 limit_reached`, and the problem body's `limit` names
which, as the entitlements name it: `invitations_per_day`, `invitations_pending`, `shares`,
`people_per_resource`, `guest_connections`, or `guest_connections_per_person` (fixed at 2, not a
plan's). The dashboard says which ("You have 20 open invitations. Cancel one, or wait for one to
be accepted."). `limit` is on these refusals only, each to the party the limit is about (the
owner's own limits to the owner; a grantee hears only that a terminal is in use, which presence
shows them anyway). A deployment may set the plan's limits unlimited.

## 9. Not built in phase 1

- **Blocking** a user (no shares either way).
- **Notices** of share events (the owner's "Not you?" notice, "Alice shared build with you"): the
  dashboard polls the lists instead.
- **Renewal**: extending an active share; share again instead.
- **The email channel**: the control plane sends no email; the owner sends the link.
- **Admin share counts** on the admin pages.
- App sharing (phase 1b) and the per-owner program-copy prompt (S-19).
