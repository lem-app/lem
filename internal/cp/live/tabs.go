// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package live

// Resources in their own tab (ADR-0014): a shell on t<core>, the resource's
// own core with the prefix t, framing its unchanged a or r origin. The
// dashboard mints a single-use code bound to a per-open secret and key
// that exist only in the browser that started the open (POST /v1/tabs);
// the shell exchanges it for a tab session bounded by the parent sign-in
// session (POST /__lem/tab/session), and from then on everything that
// creates or extends access needs a fresh signature by the open's key over
// a value the control plane issued once. No cookie is read on a t host.
//
// Codes, the nonce key, the spent set and read tokens live in memory: a
// restart forgets them, which costs an open in flight its Open again and
// every tab a new nonce and token.

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"log/slog"
	"math/big"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// ADR-0014's numbers.
const (
	TabCodeTTL  = 60 * time.Second  // a code is good this long (§4.2 step 5)
	TabNonceTTL = 60 * time.Second  // a nonce is good this long at its host (§5.2)
	TabTokenTTL = 300 * time.Second // a read token (§5.2)
	// TabCodesPerUser is how many codes one user may have remembered at
	// once, live, spent or expired alike (a code is remembered until
	// tabKeep after its expiry); past it, 429 for that user only. So no
	// user's codes fill more than TabCodesPerUser of TabCodesMax, which
	// bounds memory and takes TabCodesMax/TabCodesPerUser accounts to fill.
	TabCodesPerUser = 20
	TabCodesMax     = 100000
	// TabTokensPerSession: a fifth read token of a tab session replaces its
	// oldest.
	TabTokensPerSession = 4
	// TabRequestsPerWide is the nonce route's and every signed route's rate
	// a minute per wider network (IPv4 /24, IPv6 /48), and
	// TabRequestsPerAddr per client address (IPv4 address, IPv6 /64) within
	// it; an address at its own limit charges its network nothing. Only a request that passed the fetch checks (same-origin, its own
	// Origin), or an exchange naming a code that exists, is counted, so no
	// page of another site can spend a visitor's budget. Each window holds
	// at most TabRateKeys keys. With the per-address table full the wider
	// limit alone decides, so that filling it with addresses refuses no one
	// else; with the per-network table full, networks it does not hold
	// share TabRequestsOverflow a minute, which one of them can spend. A refusal by a network's limit
	// says so (problem scope "network").
	TabRequestsPerAddr  = 120
	TabRequestsPerWide  = 600
	TabRequestsOverflow = 6000
	TabRateKeys         = 100000
	// TabSpentPerNetwork bounds the nonces one wider network has presented
	// that the spent set still holds; past it that network's nonces are
	// refused (409) until its entries expire, and no other network's. Only
	// a nonce the control plane issued (its MAC and time good) is recorded,
	// and issuing and presenting are both charged, so a network within its
	// own rate holds TabRequestsPerWide/2 at most: the share binds networks
	// on the shared overflow allowance. TabSpentMax bounds the whole set's
	// memory; filling it takes TabSpentMax/(TabRequestsPerWide/2) networks
	// (1,667), each at its full rate the whole time.
	TabSpentPerNetwork = TabRequestsPerWide
	TabSpentMax        = 500000
	// TabReadsPerToken is the read routes' (me, presence) rate a minute per
	// read token, and TabReadsPerSession per tab session, checked first, so
	// that minting tokens does not multiply a tab session's reads. The shell
	// polls presence every 2 s (30 a minute) and reads me at load and after a
	// refresh, each window with its own token (at most TabTokensPerSession
	// per tab session).
	TabReadsPerToken   = 60
	TabReadsPerSession = TabTokensPerSession * TabReadsPerToken
	// TabSocketAuth: the tab socket's tab.auth must arrive this soon
	// after its tab.challenge, or the socket closes 4002.
	TabSocketAuth = 5 * time.Second
	// TabHandshakes bounds the tab sockets upgraded and not yet
	// authenticated, in all; TabHandshakesPerAddr per client address and
	// TabHandshakesPerWide per wider network, so that holding the global
	// bound takes TabHandshakes/TabHandshakesPerWide networks. Past any of
	// them, 503 (429 for an address's or a network's) before the upgrade.
	TabHandshakes        = 4096
	TabHandshakesPerAddr = 4
	TabHandshakesPerWide = 16
	// TabSocketsPerTab: signaling sockets one tab session holds;
	// TabSocketsPerSignIn: all of one sign-in's tab sessions together. The
	// dashboard's SocketsPerSession is counted apart.
	TabSocketsPerTab    = 8
	TabSocketsPerSignIn = 64
	// tabKeep is how long a spent or expired code is remembered after its
	// expiry, so that a late exchange is audited spent or expired.
	tabKeep = 60 * time.Second
)

// TabPathPrefix is where everything of the shell's is on a t host.
const TabPathPrefix = "/__lem/tab/"

// tabAPI is the tab API's first path segments under TabPathPrefix: any
// other path there is the shell's files.
var tabAPI = map[string]bool{"nonce": true, "session": true, "token": true, "me": true, "presence": true,
	"connections": true, "signaling": true, "shares": true}

// IsTabAPI reports a path of the tab API (ADR-0014 §5.2).
func IsTabAPI(p string) bool {
	rest, ok := strings.CutPrefix(p, TabPathPrefix)
	if !ok {
		return false
	}
	seg, _, _ := strings.Cut(rest, "/")
	return tabAPI[seg]
}

var tabLabelRE = regexp.MustCompile(`^t[a-z2-7]{20}$`)

// tabs is the hub's in-memory own-tab state.
type tabs struct {
	key   []byte // the nonce MAC key, drawn at start
	mu    sync.Mutex
	codes map[[32]byte]*tabCode // SHA-256 of the code
	users map[string][][32]byte // the codes remembered of each user
	hosts map[string]tabHostRef // a t host's resource, while a code of it is remembered
	spent map[string]spentNonce // a presented nonce, until it would expire
	// spentBy counts the spent set's entries per wider network.
	spentBy      map[string]int
	tokens       map[[32]byte]*tabToken // SHA-256 of the token
	seq          uint64                 // tokens issued
	addr         *ratelimit.Window      // per address (IPv6 /64)
	wide         *ratelimit.Window      // per IPv4 /24, IPv6 /48
	overflow     *ratelimit.Window      // networks the full wide table does not hold
	reads        *ratelimit.Window      // per read token
	sessionReads *ratelimit.Window      // per tab session
	// Tab sockets upgraded and not yet authenticated: in all, and per
	// address and per wider network.
	pending     int
	pendingAddr map[string]int
	pendingWide map[string]int
	// frames caches TabFrameHost's database answers per host, a missing
	// row's included, so that navigations to a host cost one query per
	// tabFrameTTL at most.
	frames map[string]tabFrame
}

type spentNonce struct {
	until   time.Time
	network string
}

type tabFrame struct {
	resource string
	until    time.Time
}

// tabFrameTTL and tabFramesMax bound TabFrameHost's cache.
const (
	tabFrameTTL  = 30 * time.Second
	tabFramesMax = 10000
)

// overflowKey is the one key of the overflow window.
const overflowKey = "overflow"

type tabHostRef struct {
	resource string
	codes    int
}

type tabCode struct {
	sid, userID, machineID, resource, shareID, host, copy string
	binding                                               []byte
	expires                                               time.Time
	spent                                                 bool
	// spentAudited: a refusal of this code as spent was audited; later
	// ones are not, so that resending a code grows the audit log by one
	// row at most.
	spentAudited bool
}

type tabToken struct {
	tabID, sid, host, jkt string
	seq                   uint64 // issue order: a fifth token replaces the lowest
	expires               time.Time
}

func newTabs() *tabs {
	return &tabs{key: token.Random(32), codes: map[[32]byte]*tabCode{}, users: map[string][][32]byte{},
		hosts: map[string]tabHostRef{}, spent: map[string]spentNonce{}, spentBy: map[string]int{},
		tokens: map[[32]byte]*tabToken{}, addr: ratelimit.New(TabRequestsPerAddr, time.Minute),
		wide: ratelimit.New(TabRequestsPerWide, time.Minute), overflow: ratelimit.New(TabRequestsOverflow, time.Minute),
		reads: ratelimit.New(TabReadsPerToken, time.Minute), sessionReads: ratelimit.New(TabReadsPerSession, time.Minute),
		pendingAddr: map[string]int{}, pendingWide: map[string]int{},
		frames: map[string]tabFrame{}}
}

// addCode remembers c under k (t.mu held).
func (t *tabs) addCode(k [32]byte, c *tabCode) {
	t.codes[k] = c
	t.users[c.userID] = append(t.users[c.userID], k)
	ref := t.hosts[c.host]
	t.hosts[c.host] = tabHostRef{resource: c.resource, codes: ref.codes + 1}
}

// userCodes forgets the user's codes past remembering and returns how
// many are left (t.mu held): at most TabCodesPerUser to look at.
func (t *tabs) userCodes(userID string, now time.Time) int {
	for _, k := range slices.Clone(t.users[userID]) {
		if c := t.codes[k]; c != nil && now.After(c.expires.Add(tabKeep)) {
			t.forgetCode(k)
		}
	}
	return len(t.users[userID])
}

// forgetCode drops the code k and its indexes (t.mu held).
func (t *tabs) forgetCode(k [32]byte) {
	c := t.codes[k]
	if c == nil {
		return
	}
	delete(t.codes, k)
	ks := slices.DeleteFunc(t.users[c.userID], func(x [32]byte) bool { return x == k })
	if len(ks) == 0 {
		delete(t.users, c.userID)
	} else {
		t.users[c.userID] = ks
	}
	if ref := t.hosts[c.host]; ref.codes <= 1 {
		delete(t.hosts, c.host)
	} else {
		t.hosts[c.host] = tabHostRef{resource: ref.resource, codes: ref.codes - 1}
	}
}

// prune forgets codes, spent nonces and tokens no one can use any more.
func (t *tabs) prune(now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for k, c := range t.codes {
		if now.After(c.expires.Add(tabKeep)) {
			t.forgetCode(k)
		}
	}
	for n, x := range t.spent {
		if now.After(x.until) {
			t.dropSpent(n, x)
		}
	}
	for h, f := range t.frames {
		if !now.Before(f.until) {
			delete(t.frames, h)
		}
	}
	for k, x := range t.tokens {
		if !now.Before(x.expires) {
			delete(t.tokens, k)
		}
	}
}

// ---- nonces ----------------------------------------------------------------

// Nonce domains: one the nonce route issues, one a socket's challenge
// carries. A nonce of one is never taken as the other.
const (
	nonceRoute  = 'r'
	nonceSocket = 's'
)

// nonce is 16 random bytes, the issue time (8 bytes, big-endian unix ms)
// and HMAC-SHA-256(k, domain ‖ host ‖ 0 ‖ time ‖ random): 56 bytes. The
// control plane keeps nothing when it issues one (ADR-0014 §5.2).
func (t *tabs) nonce(domain byte, host string, now time.Time) string {
	b := make([]byte, 0, 56)
	b = append(b, token.Random(16)...)
	b = binary.BigEndian.AppendUint64(b, uint64(now.UnixMilli()))
	b = append(b, t.mac(domain, host, b[16:24], b[:16])...)
	return protocol.EncodeBase64URL(b)
}

func (t *tabs) mac(domain byte, host string, when, random []byte) []byte {
	m := hmac.New(sha256.New, t.key)
	m.Write([]byte{domain})
	m.Write([]byte(host))
	m.Write([]byte{0})
	m.Write(when)
	m.Write(random)
	return m.Sum(nil)
}

// spendNonce reports whether n is a route nonce issued for host within
// TabNonceTTL and never presented before. A good nonce presented is spent,
// whether or not what it came with is then accepted. The MAC and the time
// are checked before anything is recorded, so that only nonces the control
// plane issued can fill the spent set; network, the presenter's wider
// network, holds at most TabSpentPerNetwork of it (and the whole set is
// bounded by TabSpentMax), so that a full share refuses its own network
// only.
func (t *tabs) spendNonce(host, n, network string, now time.Time) bool {
	b, err := protocol.DecodeBase64URL(n)
	if err != nil || len(b) != 56 || !hmac.Equal(b[24:], t.mac(nonceRoute, host, b[16:24], b[:16])) {
		return false
	}
	at := time.UnixMilli(int64(binary.BigEndian.Uint64(b[16:24])))
	// A nonce from the future is refused too (a clock never goes back by
	// more than the TTL in practice; a forged time cannot pass the MAC).
	if at.After(now) || now.Sub(at) > TabNonceTTL {
		return false
	}
	k := string(b)
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, seen := t.spent[k]; seen || t.spentBy[network] >= TabSpentPerNetwork || len(t.spent) >= TabSpentMax {
		return false
	}
	t.spent[k] = spentNonce{until: at.Add(TabNonceTTL + time.Millisecond), network: network}
	t.spentBy[network]++
	return true
}

// dropSpent forgets a spent nonce (t.mu held).
func (t *tabs) dropSpent(k string, x spentNonce) {
	delete(t.spent, k)
	if t.spentBy[x.network]--; t.spentBy[x.network] <= 0 {
		delete(t.spentBy, x.network)
	}
}

// ---- keys and signatures ---------------------------------------------------

// tabKey takes a public JWK only as ADR-0014 §5.2 allows: kty EC, crv
// P-256, a point on the curve, no private member. It returns the point
// (0x04 ‖ X ‖ Y) and the RFC 7638 thumbprint computed here.
func tabKey(j *wire.TabJWK) (pub []byte, jkt string, ok bool) {
	if j == nil || j.Kty != "EC" || j.Crv != "P-256" || j.D != "" {
		return nil, "", false
	}
	x, err1 := protocol.DecodeBase64URL(j.X)
	y, err2 := protocol.DecodeBase64URL(j.Y)
	if err1 != nil || err2 != nil || len(x) != 32 || len(y) != 32 {
		return nil, "", false
	}
	pub = append(append([]byte{4}, x...), y...)
	if _, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub); err != nil {
		return nil, "", false
	}
	// RFC 7638: the required members in lexicographic order, no spaces.
	th := sha256.Sum256([]byte(`{"crv":"P-256","kty":"EC","x":"` + protocol.EncodeBase64URL(x) + `","y":"` +
		protocol.EncodeBase64URL(y) + `"}`))
	return pub, protocol.EncodeBase64URL(th[:]), true
}

// tabVerify checks sig, the 64-byte IEEE P1363 form (r ‖ s) of an ECDSA
// P-256 SHA-256 signature, over msg under pub. DER and any other length
// are refused.
func tabVerify(pub []byte, msg, sig string) bool {
	s, err := protocol.DecodeBase64URL(sig)
	if err != nil || len(s) != 64 {
		return false
	}
	pk, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub)
	if err != nil {
		return false
	}
	h := sha256.Sum256([]byte(msg))
	return ecdsa.Verify(pk, h[:], new(big.Int).SetBytes(s[:32]), new(big.Int).SetBytes(s[32:]))
}

// tabSigned is the signed string: "lem-tab/1 <purpose>", the t origin and
// the purpose's fields, joined by LF, no trailing LF. Every field reaching
// it was checked against its format, none of which admits LF.
func tabSigned(purpose, origin string, fields ...string) string {
	return "lem-tab/1 " + purpose + "\n" + origin + "\n" + strings.Join(fields, "\n")
}

// ---- the t host ------------------------------------------------------------

// tabHost is the request's t host as the database keys it: lower case, no
// port (the caller matched Host against the label grammar and the port).
func tabHost(r *http.Request) string {
	h := strings.ToLower(r.Host)
	if i := strings.LastIndexByte(h, ':'); i >= 0 {
		h = h[:i]
	}
	return h
}

// tabOrigin is the request's own t origin, from Host, never from a body.
func (h *Hub) tabOrigin(r *http.Request) string { return h.labelOrigin(tabHost(r)) }

// TabOrigin is the origin of a t host (lower case, no port): https and the
// configured origin port.
func (h *Hub) TabOrigin(host string) string { return h.labelOrigin(host) }

func (h *Hub) labelOrigin(host string) string {
	if h.cfg.OriginPort != 0 {
		return "https://" + host + ":" + strconv.Itoa(h.cfg.OriginPort)
	}
	return "https://" + host
}

// tabOriginOK is the exact-Origin rule on a t host: one Origin header,
// equal to the request's own t origin.
func (h *Hub) tabOriginOK(r *http.Request) bool {
	o := r.Header.Values("Origin")
	return len(o) == 1 && o[0] == h.tabOrigin(r)
}

// tabFetchOK: one Sec-Fetch-Site, exactly same-origin, and on anything but
// a plain GET (an upgrade included) the exact Origin. The socket's upgrade
// alone (GET /__lem/tab/signaling) may come with no Sec-Fetch-Site at all, as the dashboard's own may
// (a browser need not send fetch metadata on a WebSocket handshake): the
// exact Origin and tab.auth's signature gate it, and a value other than
// same-origin is still refused.
func (h *Hub) tabFetchOK(r *http.Request) bool {
	site, sent := r.Header["Sec-Fetch-Site"]
	upgrade := httpx.IsUpgrade(r)
	switch {
	case len(site) == 1 && site[0] == "same-origin":
	case !sent && upgrade && r.Method == http.MethodGet && r.URL.Path == TabPathPrefix+"signaling":
	default:
		return false
	}
	if r.Method != http.MethodGet || upgrade {
		return h.tabOriginOK(r)
	}
	return true
}

// tabRate counts one request of the nonce route or a signed route against
// its client address and its wider network; false: it answered 429, scope
// network when the network's limit refused it. The caller has passed
// tabFetchOK, or named a code that exists: a request another site's page
// can make never reaches it. An address at its limit is refused before
// anything is charged, so that one address cannot spend its network's
// budget; then the network is charged, so that an address the network's
// limit refuses takes no room in the address table; then the address. With
// the address table full the network's limit alone decides (no address is
// refused for others' having filled it), and with the network table full
// the networks it does not hold share the overflow allowance.
func (h *Hub) tabRate(w http.ResponseWriter, r *http.Request) bool {
	ip, key := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	now := h.now()
	if h.tabs.addr.Exceeded(key, now) {
		tabLimited(w, false, time.Minute)
		return false
	}
	ok, full := h.tabs.wide.AllowBounded(httpx.Network(ip, 24, 48), now, TabRateKeys)
	if full {
		ok = h.tabs.overflow.Allow(overflowKey, now)
	}
	if !ok {
		tabLimited(w, true, time.Minute)
		return false
	}
	// Past the check above only a concurrent request of the same address
	// can refuse this one; a full table leaves the network's decision.
	h.tabs.addr.AllowBounded(key, now, TabRateKeys)
	return true
}

// tabLimited is the tab API's 429 (rate_limited, scope network for a
// network's limit), with Retry-After: the window it was refused in frees
// within retry.
func tabLimited(w http.ResponseWriter, network bool, retry time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(int(retry/time.Second)))
	if network {
		httpx.RateLimitedNetwork(w)
		return
	}
	httpx.Problem(w, "rate_limited")
}

func (h *Hub) tabNetwork(r *http.Request) string {
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	return httpx.Network(ip, 24, 48)
}

// ownTabs reports whether own tabs are on (config.Config.OwnTabs: the
// switch, and frames cross-site with the dashboard).
func (h *Hub) ownTabs() bool { return h.cfg.OwnTabs() }

// mountTabs registers the dashboard's own-tab routes; with own tabs off
// none exists, so each is the uniform not_found (ADR-0014 §11).
func (h *Hub) mountTabs(r Router) {
	r.HandleCookie("POST /v1/tabs", h.createTab)
	r.HandleCookie("POST /v1/tabs/copy", h.lowerTabCopy)
	r.HandleCookie("GET /v1/tabs/resolve/{label}", h.resolveTab)
	m := http.NewServeMux()
	m.HandleFunc("POST /__lem/tab/nonce", h.tabNonce)
	m.HandleFunc("POST /__lem/tab/session", h.tabSession)
	m.HandleFunc("POST /__lem/tab/token", h.tabToken)
	m.HandleFunc("GET /__lem/tab/me", h.tabMe)
	m.HandleFunc("GET /__lem/tab/presence", h.tabPresence)
	m.HandleFunc("POST /__lem/tab/connections", h.tabConnect)
	m.HandleFunc("GET /__lem/tab/signaling", h.tabSignaling)
	m.HandleFunc("POST /__lem/tab/shares/{share_id}/revoke", h.tabRevokeShare)
	m.HandleFunc(TabPathPrefix, func(w http.ResponseWriter, _ *http.Request) { httpx.NotFound(w) })
	h.tabMux = m
}

// ServeTab serves the tab API (ADR-0014 §5.2) on a t host; the caller
// matched the host and set the API headers, and no cookie reaches it.
// Every route but the exchange (whose refusal spends its code) refuses a
// Sec-Fetch-Site other than same-origin and, on a POST or the upgrade, an
// Origin other than the request's own t origin, before anything else.
func (h *Hub) ServeTab(w http.ResponseWriter, r *http.Request) {
	if h.tabMux == nil {
		httpx.NotFound(w)
		return
	}
	if r.URL.Path != TabPathPrefix+"session" && !h.tabFetchOK(r) {
		httpx.Problem(w, "forbidden_origin")
		return
	}
	h.tabMux.ServeHTTP(w, r)
}

// ---- the dashboard's routes ------------------------------------------------

// tabAccess is the decision POST /v1/tabs and the exchange make, as POST
// /v1/connections authorises (ADR-0014 §4.2 step 5): the machine's owner,
// for a terminal or app in its inventory; or the grantee of an active,
// unexpired share of that resource (an app share only where apps can be
// shared, and not to an engine online below sharing apps' version).
// false: not_found.
func (h *Hub) tabAccess(ctx context.Context, p auth.Principal, machineID, resource, shareID string) (bool, error) {
	kind, err := h.resourceKind(ctx, machineID, resource)
	if err != nil {
		return false, err
	}
	if shareID == "" {
		_, err := h.az.Authorize(ctx, p, authz.MachineConnect, authz.Machine(machineID))
		if errors.Is(err, authz.ErrNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return shareableKind(kind, resource), nil
	}
	if !h.sharing() {
		return false, nil
	}
	t, err := authz.Grantee{DB: h.db}.Authorize(ctx, p, shareID, machineID, resource, h.now())
	if errors.Is(err, authz.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if kind != t.Share.ResourceKind || !shareableKind(kind, resource) || (kind == store.KindApp && !h.appSharing()) {
		return false, nil
	}
	if a := h.engine(machineID); kind == store.KindApp && a != nil && !a.appSharing() {
		return false, nil
	}
	return true, nil
}

// createTab is POST /v1/tabs (ADR-0014 §4.2 step 5): a cookie route (the
// exact Origin, Sec-Fetch-Site, a live session and Lem-User apply). It
// mints a code bound to the session, user, machine, resource, share, t
// host and binding, and answers the t host's land URL, which the control
// plane builds: no part of it is the caller's but the open ID. A guest's
// program copy is off whatever the body said, and an app's has none.
func (h *Hub) createTab(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "tab.create.request")
	if !ok {
		return
	}
	req := v.(*wire.TabCreateRequest)
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	ctx := r.Context()
	allowed, err := h.tabAccess(ctx, p, req.MachineID, req.Resource, req.ShareID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if !allowed {
		httpx.NotFound(w)
		return
	}
	host, err := protocol.TabHost(h.cfg.PublicOrigin, p.User.ID, req.MachineID, req.Resource, h.cfg.OriginSuffix)
	if err != nil {
		httpx.NotFound(w)
		return
	}
	binding, err := protocol.DecodeBase64URL(req.Binding)
	if err != nil || len(binding) != 32 {
		httpx.Problem(w, "bad_request")
		return
	}
	copyMode := "off"
	if req.ShareID == "" && terminalID(req.Resource) && req.Copy != "" {
		copyMode = req.Copy
	}
	code := token.Random(32)
	now := h.now()
	h.tabs.mu.Lock()
	// Every code of the user's still remembered counts, spent and expired
	// ones too: burning codes as fast as they are minted does not let one
	// user's codes fill the global bound.
	if h.tabs.userCodes(p.User.ID, now) >= TabCodesPerUser || len(h.tabs.codes) >= TabCodesMax {
		h.tabs.mu.Unlock()
		httpx.Problem(w, "rate_limited")
		return
	}
	h.tabs.addCode(sha256.Sum256(code), &tabCode{sid: p.Session.SID, userID: p.User.ID, machineID: req.MachineID,
		resource: req.Resource, shareID: req.ShareID, host: host, copy: copyMode, binding: binding,
		expires: now.Add(TabCodeTTL)})
	h.tabs.mu.Unlock()
	httpx.Reply(w, r, http.StatusCreated, "tab.create.response", wire.TabCreateResponse{
		URL: h.labelOrigin(host) + TabPathPrefix + "land#i=" + req.OpenID + "&c=" + protocol.EncodeBase64URL(code),
	})
}

// lowerTabCopy is POST /v1/tabs/copy (ADR-0014 §9): the dashboard lowered
// a machine's program copy; this session's live owner tab sessions for the
// machine whose mode is higher take the lower one, and their sockets are
// told (tab.copy). It never raises: the schema refuses allow, and a mode
// at or below the one asked for is left as it is.
func (h *Hub) lowerTabCopy(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "tab.copy.request")
	if !ok {
		return
	}
	req := v.(*wire.TabCopyRequest)
	ids, err := h.db.LowerTabCopy(r.Context(), p.Session.SID, req.MachineID, req.Copy, h.now())
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	in := map[string]bool{}
	for _, id := range ids {
		in[id] = true
	}
	for _, b := range h.tabSockets(func(t *tabSocket) bool { return in[t.id] }) {
		b.p.send(&wire.TabCopy{Envelope: env(), Copy: req.Copy})
	}
	w.WriteHeader(http.StatusNoContent)
}

// resolveTab is GET /v1/tabs/resolve/{label}: the resource whose t label
// this is for the signed-in user, among their own terminals and apps and
// the active shares they hold, computed as for frames (ADR-0014 §4.2 step
// 4). Anything else, a label of another user's included, is the uniform
// not_found, and the dashboard then navigates nowhere.
func (h *Hub) resolveTab(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	label := r.PathValue("label")
	if !tabLabelRE.MatchString(label) {
		httpx.NotFound(w)
		return
	}
	ctx := r.Context()
	host := label + "." + h.cfg.OriginSuffix
	is := func(machineID, resource string) bool {
		x, err := protocol.TabHost(h.cfg.PublicOrigin, p.User.ID, machineID, resource, h.cfg.OriginSuffix)
		return err == nil && x == host
	}
	ms, err := h.db.MachinesByTenant(ctx, p.Tenant.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	for _, m := range ms {
		if m.Status != "active" {
			continue
		}
		items, err := h.inventoryItems(ctx, m.ID)
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		for _, it := range items {
			if shareableKind(it.Ref.Kind, it.Ref.ID) && is(m.ID, it.Ref.ID) {
				if ok, err := h.tabAccess(ctx, p, m.ID, it.Ref.ID, ""); err != nil || !ok {
					break
				}
				httpx.Reply(w, r, http.StatusOK, "tab.resolve.response",
					wire.TabResolveResponse{MachineID: m.ID, Resource: it.Ref.ID})
				return
			}
		}
	}
	if h.sharing() {
		ss, _, err := h.db.ListGranteeShares(ctx, p.User.ID, h.trustedEmail(p.User), h.now())
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		for _, s := range ss {
			if s.State != store.ShareActive || !is(s.MachineID, s.ResourceID) {
				continue
			}
			if ok, err := h.tabAccess(ctx, p, s.MachineID, s.ResourceID, s.ID); err == nil && ok {
				httpx.Reply(w, r, http.StatusOK, "tab.resolve.response",
					wire.TabResolveResponse{MachineID: s.MachineID, Resource: s.ResourceID, ShareID: s.ID})
				return
			}
		}
	}
	httpx.NotFound(w)
}

// TabFrameHost is the one a or r host the shell at host (a t host, lower
// case, no port) frames, with the configured port: the resource of a code
// for host still remembered, else of a tab session at host (every code and
// row of a host is for one resource: the host is derived from it). ""
// when neither exists: the shell then frames nothing until it has opened.
// The database's answer, none included, is kept tabFrameTTL per host, so
// that navigations to a host query it once in that time at most; a code of
// the host, which an open's shell load follows, is looked at first, and
// outlives a stale "none" (it is remembered past tabFrameTTL).
func (h *Hub) TabFrameHost(ctx context.Context, host string) string {
	now := h.now()
	h.tabs.mu.Lock()
	resource := h.tabs.hosts[host].resource
	f, cached := h.tabs.frames[host]
	h.tabs.mu.Unlock()
	if resource == "" && cached && now.Before(f.until) {
		resource = f.resource
	} else if resource == "" {
		if q := h.frameQueried.Load(); q != nil {
			(*q)()
		}
		var err error
		if resource, err = h.db.TabResourceOfHost(ctx, host); err != nil && !errors.Is(err, store.ErrNotFound) {
			return ""
		}
		h.tabs.mu.Lock()
		if len(h.tabs.frames) >= tabFramesMax {
			for k := range h.tabs.frames { // full: drop any one
				delete(h.tabs.frames, k)
				break
			}
		}
		h.tabs.frames[host] = tabFrame{resource: resource, until: now.Add(tabFrameTTL)}
		h.tabs.mu.Unlock()
	}
	if resource == "" {
		return ""
	}
	prefix, err := protocol.OriginPrefix(resource)
	if err != nil || !strings.HasPrefix(host, protocol.TabPrefix) {
		return ""
	}
	return h.labelOrigin(prefix + host[len(protocol.TabPrefix):])
}

// ---- the t host's API ------------------------------------------------------

// tabNonce is POST /__lem/tab/nonce.
func (h *Hub) tabNonce(w http.ResponseWriter, r *http.Request) {
	if !h.tabRate(w, r) || !httpx.EmptyBody(w, r, "tab.nonce.request") {
		return
	}
	httpx.Reply(w, r, http.StatusOK, "tab.nonce.response",
		wire.TabNonceResponse{Nonce: h.tabs.nonce(nonceRoute, tabHost(r), h.now())})
}

// Exchange refusal reasons (audit tab.exchange_refused).
const (
	refusedSpent     = "spent"
	refusedExpired   = "expired"
	refusedBinding   = "binding"
	refusedSignature = "signature"
	refusedAccess    = "access"
	refusedNoRecord  = "no_record"
)

// tabSession is POST /__lem/tab/session, the exchange (ADR-0014 §4.2 steps
// 6 and 7). The code is spent by any attempt that names it, and every
// refusal is the uniform not_found, audited with its reason when the code
// existed, and a code's refusal as spent once only: so a code adds two
// audit rows at most however often it is sent. The fetch checks come after
// the code is read, so that a request from another origin spends it too.
// A request that passed them, or that names a code that exists, counts
// against the rate; another site's page, which can know no code, cannot
// spend the budget of the tabs of whoever visits it (its request is a map
// lookup answered not_found).
func (h *Hub) tabSession(w http.ResponseWriter, r *http.Request) {
	fetchOK := h.tabFetchOK(r)
	if fetchOK && !h.tabRate(w, r) {
		return
	}
	v, ok := httpx.Decode(w, r, "tab.session.request")
	if !ok {
		return
	}
	req := v.(*wire.TabSessionRequest)
	raw, err := protocol.DecodeBase64URL(req.Code)
	if err != nil || len(raw) != 32 {
		httpx.NotFound(w)
		return
	}
	ctx, now, host, k := r.Context(), h.now(), tabHost(r), sha256.Sum256(raw)
	h.tabs.mu.Lock()
	exists := h.tabs.codes[k] != nil
	h.tabs.mu.Unlock()
	if !exists {
		httpx.NotFound(w) // never existed, or long gone: no audit
		return
	}
	if !fetchOK && !h.tabRate(w, r) {
		return
	}
	h.tabs.mu.Lock()
	c := h.tabs.codes[k]
	var was tabCode
	audited := false
	if c != nil {
		was = *c
		c.spent = true
		audited = c.spentAudited
		if was.spent {
			c.spentAudited = true
		}
	}
	h.tabs.mu.Unlock()
	if c == nil {
		httpx.NotFound(w) // forgotten meanwhile: no audit
		return
	}
	refuse := func(reason string) {
		h.audit(ctx, audit.Event{Type: audit.TabExchangeRefused, ActorID: was.userID, SessionSID: was.sid,
			MachineID: was.machineID, ResourceID: was.resource, GrantID: was.shareID, ClientIP: h.tabNetwork(r),
			Reason: reason})
		httpx.NotFound(w)
	}
	switch {
	case was.spent && audited:
		httpx.NotFound(w)
		return
	case was.spent:
		refuse(refusedSpent)
		return
	case !now.Before(was.expires):
		refuse(refusedExpired)
		return
	case req.O == "" && req.JWK == nil && req.Sig == "":
		refuse(refusedNoRecord) // §4.2 step 7: a window that did not start this open burns it
		return
	case host != was.host || !h.tabFetchOK(r) || req.O == "" || req.JWK == nil || req.Sig == "":
		refuse(refusedBinding)
		return
	}
	o, err := protocol.DecodeBase64URL(req.O)
	pub, jkt, keyOK := tabKey(req.JWK)
	if !keyOK {
		refuse(refusedSignature)
		return
	}
	jktRaw, _ := protocol.DecodeBase64URL(jkt)
	b := sha256.Sum256(append(append([]byte{}, o...), jktRaw...))
	if err != nil || len(o) != 32 || subtle.ConstantTimeCompare(b[:], was.binding) != 1 {
		refuse(refusedBinding)
		return
	}
	if !tabVerify(pub, tabSigned("session", h.tabOrigin(r), protocol.EncodeBase64URL(k[:])), req.Sig) {
		refuse(refusedSignature)
		return
	}
	p, err := h.principal(ctx, was.sid, was.userID)
	if err != nil {
		refuse(refusedAccess)
		return
	}
	if ok, err := h.tabAccess(ctx, p, was.machineID, was.resource, was.shareID); err != nil || !ok {
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		refuse(refusedAccess)
		return
	}
	t, rekeyed, replaced, err := h.db.OpenTab(ctx, store.TabSession{ID: token.NewID("tab", now), ParentSID: was.sid,
		UserID: was.userID, MachineID: was.machineID, ResourceID: was.resource, ShareID: was.shareID, Host: host,
		JKT: jkt, PublicKey: pub, Copy: was.copy}, now,
		audit.Event{Type: audit.TabOpened, ActorID: was.userID, TenantID: p.Tenant.ID, SessionSID: was.sid,
			MachineID: was.machineID, ResourceID: was.resource, GrantID: was.shareID, ClientIP: h.tabNetwork(r)})
	switch {
	case errors.Is(err, store.ErrTabKeyKnown):
		refuse(refusedBinding) // every open makes a new key
		return
	case errors.Is(err, store.ErrNotFound):
		refuse(refusedAccess) // the parent was revoked meanwhile
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	h.tabs.mu.Lock()
	delete(h.tabs.frames, host) // its shell now frames the resource
	h.tabs.mu.Unlock()
	if rekeyed {
		h.tabRekeyed(t.ID, jkt)
	}
	if len(replaced) > 0 {
		h.tabsEnded(replaced)
	}
	h.replyToken(w, r, t.ID, was.sid, host, jkt)
}

// principal is the parent session's principal, made by auth (a live
// session of an active user), for authorising and minting under it.
func (h *Hub) principal(ctx context.Context, sid, user string) (auth.Principal, error) {
	if h.sessionAs == nil {
		return auth.Principal{}, auth.ErrUnauthenticated
	}
	return h.sessionAs(ctx, sid, user)
}

// replyToken issues a read token for a live tab session and answers it.
func (h *Hub) replyToken(w http.ResponseWriter, r *http.Request, tabID, sid, host, jkt string) {
	tok := token.Random(32)
	now := h.now()
	h.tabs.mu.Lock()
	h.tabs.seq++
	var mine [][32]byte
	for k, x := range h.tabs.tokens {
		if x.tabID == tabID {
			mine = append(mine, k)
		}
	}
	for len(mine) >= TabTokensPerSession {
		oldest := 0
		for i, k := range mine {
			if h.tabs.tokens[k].seq < h.tabs.tokens[mine[oldest]].seq {
				oldest = i
			}
		}
		delete(h.tabs.tokens, mine[oldest])
		mine = append(mine[:oldest], mine[oldest+1:]...)
	}
	h.tabs.tokens[sha256.Sum256(tok)] = &tabToken{tabID: tabID, sid: sid, host: host, jkt: jkt, seq: h.tabs.seq,
		expires: now.Add(TabTokenTTL)}
	h.tabs.mu.Unlock()
	_ = h.db.TouchTab(r.Context(), tabID, now)
	httpx.Reply(w, r, http.StatusOK, "tab.token.response", wire.TabTokenResponse{State: wire.TabLive,
		Token: protocol.EncodeBase64URL(tok), ExpiresIn: int(TabTokenTTL / time.Second)})
}

// tabEnd is why a tab session can no longer be used, "" while it can: its
// recorded end, else what its parent session, user, share and machine say
// now (ADR-0014 §5.1: checked at the call, not only by the sweeps). A
// revoked parent is signed_out, never expired.
func (h *Hub) tabEnd(ctx context.Context, st store.TabState) (string, error) {
	now := h.now()
	switch {
	case st.EndedAt != nil:
		return st.EndReason, nil
	case st.ParentRevoked || !st.UserActive:
		return store.TabSignedOut, nil
	case st.IdleExpiresAt.Unix() <= now.Unix() || st.AbsoluteExpiry.Unix() <= now.Unix():
		return store.TabExpired, nil
	}
	m, err := h.db.MachineByID(ctx, st.MachineID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && m.Status != "active") {
		return store.TabGone, nil
	}
	if err != nil {
		return "", err
	}
	if st.ShareID != "" {
		s, err := h.db.ShareByID(ctx, st.ShareID)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (!h.sharing() || s.State != store.ShareActive ||
			s.GranteeUserID != st.UserID || s.NotAfter == nil || !now.Before(*s.NotAfter))) {
			return store.TabShareEnded, nil
		}
		if err != nil {
			return "", err
		}
	} else if role, err := h.db.Role(ctx, m.TenantID, st.UserID); err != nil || role != "owner" {
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return "", err
		}
		return store.TabGone, nil
	}
	// A resource the machine's engine reported and no longer lists is gone;
	// before any report there is nothing to tell (not recorded: only a
	// removed machine ends the row as gone).
	if inv, err := h.db.InventoryOf(ctx, st.MachineID); err == nil {
		if items, err := h.inventoryItems(ctx, inv.MachineID); err == nil {
			listed := false
			for _, it := range items {
				listed = listed || it.Ref.ID == st.ResourceID
			}
			if !listed {
				return store.TabGone, nil
			}
		}
	} else if !errors.Is(err, store.ErrNotFound) {
		return "", err
	}
	return "", nil
}

// signedKey is the start of every signed route after its body decoded:
// the address's rate, the nonce spent (409 conflict when it is not good),
// the key found at this host (the problem unknown for a key no row has
// held) and the signature over msg checked under it (404). It returns the
// row read with the key.
//
// unknown is unknown_key on the token route alone (ADR-0014 §8): the
// shell clears its partition for that code only, so a 404 for anything
// else (own tabs switched off, a signature that does not verify after the
// origin line changed) never clears. Elsewhere it is the uniform
// not_found.
func (h *Hub) signedKey(w http.ResponseWriter, r *http.Request, unknown, nonce, jkt, sig string,
	msg func(origin string) string) (store.TabState, bool) {
	host := tabHost(r)
	if !h.tabs.spendNonce(host, nonce, h.tabNetwork(r), h.now()) {
		httpx.Problem(w, "conflict")
		return store.TabState{}, false
	}
	st, pub, err := h.db.TabByKey(r.Context(), host, jkt)
	if errors.Is(err, store.ErrNotFound) {
		httpx.Problem(w, unknown)
		return st, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return st, false
	}
	if !tabVerify(pub, msg(h.tabOrigin(r)), sig) {
		httpx.NotFound(w)
		return st, false
	}
	return st, true
}

// tabToken is POST /__lem/tab/token: a read token for the current key of a
// live tab session, or why it ended, or rekeyed for a key it held before.
func (h *Hub) tabToken(w http.ResponseWriter, r *http.Request) {
	if !h.tabRate(w, r) {
		return
	}
	v, ok := httpx.Decode(w, r, "tab.token.request")
	if !ok {
		return
	}
	req := v.(*wire.TabTokenRequest)
	st, ok := h.signedKey(w, r, "unknown_key", req.Nonce, req.JKT, req.Sig, func(o string) string {
		return tabSigned("token", o, req.Nonce)
	})
	if !ok {
		return
	}
	if !st.Current {
		httpx.Reply(w, r, http.StatusOK, "tab.token.response", wire.TabTokenResponse{State: wire.TabRekeyed})
		return
	}
	end, err := h.tabEnd(r.Context(), st)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if end != "" {
		httpx.Reply(w, r, http.StatusOK, "tab.token.response", wire.TabTokenResponse{State: end})
		return
	}
	h.replyToken(w, r, st.ID, st.ParentSID, st.Host, st.JKT)
}

// tabByToken is the read routes' credential: Authorization: LemTab
// <token>, a live token of this host, for its tab session's current key,
// the tab session usable. Anything else is 401 unauthenticated.
func (h *Hub) tabByToken(w http.ResponseWriter, r *http.Request) (store.TabState, bool) {
	vs := r.Header.Values("Authorization")
	var raw []byte
	if len(vs) == 1 {
		if s, ok := strings.CutPrefix(vs[0], "LemTab "); ok {
			raw, _ = protocol.DecodeBase64URL(s)
		}
	}
	if len(raw) != 32 {
		httpx.Problem(w, "unauthenticated")
		return store.TabState{}, false
	}
	k := sha256.Sum256(raw)
	now := h.now()
	h.tabs.mu.Lock()
	t := h.tabs.tokens[k]
	var x tabToken
	if t != nil {
		x = *t
	}
	h.tabs.mu.Unlock()
	if t == nil || !now.Before(x.expires) || x.host != tabHost(r) {
		httpx.Problem(w, "unauthenticated")
		return store.TabState{}, false
	}
	// Each read costs several queries: a tab session reads at its rate,
	// checked first (minting tokens does not multiply it), and each of its
	// tokens at its own.
	if h.tabs.sessionReads.Exceeded(x.tabID, now) || !h.tabs.reads.Allow(string(k[:]), now) {
		tabLimited(w, false, time.Minute)
		return store.TabState{}, false
	}
	h.tabs.sessionReads.Add(x.tabID, now)
	st, err := h.db.TabByID(r.Context(), x.tabID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		httpx.Internal(w, r, err)
		return st, false
	}
	end := "gone"
	if err == nil && st.JKT == x.jkt && st.Host == x.host {
		if end, err = h.tabEnd(r.Context(), st); err != nil {
			httpx.Internal(w, r, err)
			return st, false
		}
	}
	if end != "" {
		h.tabs.mu.Lock()
		delete(h.tabs.tokens, k)
		h.tabs.mu.Unlock()
		httpx.Problem(w, "unauthenticated")
		return st, false
	}
	return st, true
}

// tabMe is GET /__lem/tab/me: what the shell needs for its frame's init
// and its bar, from the tab session alone.
func (h *Hub) tabMe(w http.ResponseWriter, r *http.Request) {
	st, ok := h.tabByToken(w, r)
	if !ok {
		return
	}
	vs := h.views(r.Context())
	out := wire.TabMeResponse{UserID: st.UserID, OwnerID: st.UserID, MachineID: st.MachineID, Resource: st.ResourceID,
		Kind: "terminal", Copy: st.Copy, ShareID: st.ShareID}
	if appID(st.ResourceID) {
		out.Kind = "app"
	}
	out.AccountName, _, _, _ = vs.person(st.UserID)
	m := vs.machine(st.MachineID)
	if m != nil {
		out.MachineAlias = m.Alias
	}
	it, listed := vs.item(st.MachineID, st.ResourceID)
	if listed {
		out.ResourceLabel = it.Label
		if out.Kind == "app" && it.Upstream != nil {
			out.Upstream = &wire.FrameUpstream{Port: it.Upstream.Port, Family: it.Upstream.Family}
		}
	}
	if st.ShareID == "" {
		if m != nil {
			out.EngineVersion = m.EngineVersion
		}
	} else {
		s, err := h.db.ShareByID(r.Context(), st.ShareID)
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		out.Role = string(s.Role)
		out.OwnerID = s.OwnerUserID
		out.OwnerName, _, _, _ = vs.person(s.OwnerUserID)
		if s.ResourceKind == store.KindApp && s.Held == store.HeldListenerChanged {
			out.Held = wire.HeldListenerChanged
		}
		out.Copy = "off"
	}
	httpx.Reply(w, r, http.StatusOK, "tab.me.response", out)
}

// tabPresence is GET /__lem/tab/presence: presence.response for the tab
// session's one resource, filtered here (ADR-0014 §7.3): the owner's rows
// of the machine's presence for this resource only, with the resource's
// active shares (what the owner's Stop sharing names); a guest's as GET
// /v1/shared/{share_id}/presence, and never a share.
func (h *Hub) tabPresence(w http.ResponseWriter, r *http.Request) {
	st, ok := h.tabByToken(w, r)
	if !ok {
		return
	}
	owner := st.UserID
	if st.ShareID != "" {
		s, err := h.db.ShareByID(r.Context(), st.ShareID)
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		owner = s.OwnerUserID
	}
	out, err := h.presenceOf(r.Context(), st.MachineID, owner, st.ResourceID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// The owner's shares, while sharing is on: with it off, revoke answers
	// not_found, so the list would offer Stop sharing that cannot work.
	if st.ShareID == "" && h.sharing() {
		if out.Shares, err = h.tabShares(r.Context(), st); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	}
	httpx.Reply(w, r, http.StatusOK, "presence.response", out)
}

// TabSharesMax is presence.response's shares max_items. Past it the first
// TabSharesMax by share ID (creation order) are listed, so that an owner
// with more on one resource still gets presence rather than a reply that
// fails its own schema.
const TabSharesMax = 500

// tabShares is the owner's tab's list of the active shares of its one
// resource, as the Workspace's owner view filters the sharing list:
// state active, this machine, this resource, the owner's own.
func (h *Hub) tabShares(ctx context.Context, st store.TabState) ([]wire.TabShare, error) {
	active, err := h.db.ActiveSharesForMachine(ctx, st.MachineID)
	if err != nil {
		return nil, err
	}
	vs := h.views(ctx)
	var out []wire.TabShare
	for _, s := range active {
		if s.ResourceID != st.ResourceID || s.OwnerUserID != st.UserID || s.State != store.ShareActive ||
			s.GranteeUserID == "" {
			continue
		}
		if len(out) == TabSharesMax {
			break
		}
		x := wire.TabShare{ID: s.ID, GranteeID: s.GranteeUserID, Role: string(s.Role), State: string(s.State)}
		x.GranteeName, _, _, _ = vs.person(s.GranteeUserID)
		out = append(out, x)
	}
	return out, nil
}

// tabPower is what every route that creates access requires after its
// signature (ADR-0014 §5.2): the key the tab session's current one, the
// tab session usable, and its parent's principal. 404 otherwise.
func (h *Hub) tabPower(w http.ResponseWriter, r *http.Request, st store.TabState) (auth.Principal, bool) {
	if !st.Current {
		httpx.NotFound(w)
		return auth.Principal{}, false
	}
	end, err := h.tabEnd(r.Context(), st)
	if err != nil {
		httpx.Internal(w, r, err)
		return auth.Principal{}, false
	}
	if end != "" {
		httpx.NotFound(w)
		return auth.Principal{}, false
	}
	p, err := h.principal(r.Context(), st.ParentSID, st.UserID)
	if err != nil {
		httpx.NotFound(w)
		return p, false
	}
	return p, true
}

// tabConnect is POST /__lem/tab/connections: connection.create for the tab
// session's one resource, by POST /v1/connections' own code and checks;
// the user, machine, resource and share come from the tab session.
func (h *Hub) tabConnect(w http.ResponseWriter, r *http.Request) {
	if !h.tabRate(w, r) {
		return
	}
	v, ok := httpx.Decode(w, r, "tab.connection.create.request")
	if !ok {
		return
	}
	req := v.(*wire.TabConnectionCreateRequest)
	st, ok := h.signedKey(w, r, "not_found", req.Nonce, req.JKT, req.Sig, func(o string) string {
		// replaces, when present, is signed after transport: a body that
		// adds or drops it no longer matches its signature.
		if req.Replaces != "" {
			return tabSigned("connect", o, req.Nonce, req.FPB, req.Transport, req.Replaces)
		}
		return tabSigned("connect", o, req.Nonce, req.FPB, req.Transport)
	})
	if !ok {
		return
	}
	p, ok := h.tabPower(w, r, st)
	if !ok {
		return
	}
	h.connect(w, r, p, &wire.ConnectionCreateRequest{UserID: st.UserID, MachineID: st.MachineID,
		Resource: st.ResourceID, ShareID: st.ShareID, FPB: req.FPB, Transport: req.Transport, Replaces: req.Replaces},
		&tabRef{id: st.ID, jkt: st.JKT})
}

// tabRevokeShare is POST /__lem/tab/shares/{share_id}/revoke: the owner's
// Stop sharing from a tab (ADR-0014 §7.3), as POST
// /v1/shares/{share_id}/revoke, for a share of the tab session's own
// resource only; a guest's tab session, another resource's share or
// anything else is the uniform not_found.
func (h *Hub) tabRevokeShare(w http.ResponseWriter, r *http.Request) {
	if !h.tabRate(w, r) {
		return
	}
	shareID := r.PathValue("share_id")
	if !protocol.ValidShareID(shareID) {
		httpx.NotFound(w)
		return
	}
	v, ok := httpx.Decode(w, r, "tab.revoke.request")
	if !ok {
		return
	}
	req := v.(*wire.TabRevokeRequest)
	st, ok := h.signedKey(w, r, "not_found", req.Nonce, req.JKT, req.Sig, func(o string) string {
		return tabSigned("revoke", o, req.Nonce, shareID)
	})
	if !ok {
		return
	}
	p, ok := h.tabPower(w, r, st)
	if !ok {
		return
	}
	ctx := r.Context()
	if !h.sharing() || st.ShareID != "" {
		httpx.NotFound(w)
		return
	}
	s, err := h.db.ShareByID(ctx, shareID)
	switch {
	case errors.Is(err, store.ErrNotFound) || (err == nil && (s.OwnerUserID != p.User.ID ||
		s.MachineID != st.MachineID || s.ResourceID != st.ResourceID)):
		httpx.NotFound(w)
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	out, err := h.db.StopSharing(ctx, s.ID, p.User.ID, h.now(), store.From{ClientIP: ip, SessionSID: st.ParentSID})
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
		return
	case errors.Is(err, store.ErrConflict):
	case err != nil:
		httpx.Internal(w, r, err)
		return
	default:
		h.sharesEnded(ctx, []store.Share{out})
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- the tab's signaling socket --------------------------------------------

// tabSocket is what a tab signaling socket belongs to: one tab session,
// under one key, at one host.
type tabSocket struct{ id, jkt, host string }

// tabRef is the tab session and key a connection is made under; nil for
// the dashboard's.
type tabRef struct{ id, jkt string }

func (t *tabRef) tabID() string {
	if t == nil {
		return ""
	}
	return t.id
}

func (t *tabRef) key() string {
	if t == nil {
		return ""
	}
	return t.jkt
}

// tabSignaling is GET /__lem/tab/signaling (ADR-0014 §5.2). The upgrade
// carries no credential: the control plane's first frame is tab.challenge
// with a nonce of this socket's, and tab.auth must answer it, signed by the
// tab session's current key, within TabSocketAuth, or the socket closes
// 4002 having been sent nothing else. From then on it carries the
// signaling channel's connection messages for connections made under its
// tab session with its key, the heartbeat, and tab.copy; it ends with the
// tab session (4001) or the key (4000).
func (h *Hub) tabSignaling(w http.ResponseWriter, r *http.Request) {
	if !h.tabRate(w, r) {
		return
	}
	// Sockets that have yet to authenticate are bounded per address, per
	// wider network and in all, as the engines' handshakes are: each holds
	// buffers and two goroutines for up to TabSocketAuth.
	release, ok := h.tabs.pend(w, r, h.cfg.TrustProxyHeaders)
	if !ok {
		return
	}
	authWait := sync.OnceFunc(release)
	defer authWait()
	up := websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096, CheckOrigin: h.tabOriginOK}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := newPeer(ws, wire.ChanSignaling, maxSignalingBytes, false)
	if !h.enter(p) {
		p.close(wire.SignalingReconnect, "control plane restarting")
		p.drain()
		return
	}
	defer h.leave(p)
	host, origin := tabHost(r), h.tabOrigin(r)
	ctx := context.WithoutCancel(r.Context())
	n := h.tabs.nonce(nonceSocket, host, h.now())
	p.send(&wire.TabChallenge{Envelope: env(), Nonce: n})
	v, err := p.read(TabSocketAuth)
	authWait()
	a, isAuth := v.(*wire.TabAuth)
	if err != nil || !isAuth {
		p.close(wire.SignalingProtocol, "no tab.auth")
		p.drain()
		return
	}
	st, pub, err := h.db.TabByKey(ctx, host, a.JKT)
	if err != nil || !tabVerify(pub, tabSigned("socket", origin, n), a.Sig) {
		p.close(wire.SignalingProtocol, "tab.auth refused")
		p.drain()
		return
	}
	if !st.Current {
		p.close(wire.SignalingReconnect, "rekeyed")
		p.drain()
		return
	}
	pr, err := h.principal(ctx, st.ParentSID, st.UserID)
	end, err2 := h.tabEnd(ctx, st)
	if err != nil || err2 != nil || end != "" {
		p.close(wire.SignalingSessionEnded, "tab session ended")
		p.drain()
		return
	}
	b := &browserSession{p: p, p0: pr, msgs: ratelimit.New(MessagesPerMinute, time.Minute),
		tab: &tabSocket{id: st.ID, jkt: st.JKT, host: host}}
	if f := h.beforeTabRegister.Load(); f != nil {
		(*f)()
	}
	if !h.addTabBrowser(b) {
		p.close(wire.SignalingProtocol, "too many sockets")
		p.drain()
		return
	}
	defer h.browserGone(b)
	// An end or a re-key that ran before this socket was registered did
	// not see it: check again now that tabsEnded and tabRekeyed would.
	if now, err := h.db.TabByID(ctx, st.ID); err != nil || now.JKT != st.JKT {
		p.close(wire.SignalingReconnect, "rekeyed")
		return
	} else if end, err := h.tabEnd(ctx, now); err != nil || end != "" {
		p.close(wire.SignalingSessionEnded, "tab session ended")
		return
	}
	p.keepalive = true
	for {
		v, err := b.p.read(h.t.Idle)
		if err != nil {
			if errors.Is(err, errOversize) || errors.Is(err, errRefused) {
				b.p.close(wire.SignalingProtocol, "message refused")
			}
			return
		}
		if !b.msgs.Allow("", time.Now()) {
			b.p.close(wire.SignalingProtocol, "message rate")
			return
		}
		if !h.browserMessage(ctx, b, v) {
			b.p.close(wire.SignalingProtocol, "unexpected message")
			return
		}
	}
}

// pend counts a tab socket that has yet to authenticate against its
// address, its wider network and the whole, or answers 429 (scope network
// for the network's bound) or 503 (the whole's) and false. release undoes
// it, once.
func (t *tabs) pend(w http.ResponseWriter, r *http.Request, trustProxy bool) (release func(), ok bool) {
	ip, key := httpx.ClientAddr(r, trustProxy)
	network := httpx.Network(ip, 24, 48)
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case t.pendingWide[network] >= TabHandshakesPerWide:
		tabLimited(w, true, TabSocketAuth)
		return nil, false
	case t.pendingAddr[key] >= TabHandshakesPerAddr:
		tabLimited(w, false, TabSocketAuth)
		return nil, false
	case t.pending >= TabHandshakes:
		w.Header().Set("Retry-After", strconv.Itoa(int(TabSocketAuth/time.Second)))
		httpx.Problem(w, "unavailable")
		return nil, false
	}
	t.pending++
	t.pendingAddr[key]++
	t.pendingWide[network]++
	return func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		t.pending--
		if t.pendingAddr[key]--; t.pendingAddr[key] <= 0 {
			delete(t.pendingAddr, key)
		}
		if t.pendingWide[network]--; t.pendingWide[network] <= 0 {
			delete(t.pendingWide, network)
		}
	}, true
}

// addTabBrowser registers b, an authenticated tab socket (already entered
// as served), unless its tab session already has TabSocketsPerTab or its
// sign-in's tab sessions TabSocketsPerSignIn.
func (h *Hub) addTabBrowser(b *browserSession) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	n, all := 0, 0
	for x := range h.browsers {
		if x.tab != nil && x.p0.Session.SID == b.p0.Session.SID {
			all++
			if x.tab.id == b.tab.id {
				n++
			}
		}
	}
	if n >= TabSocketsPerTab || all >= TabSocketsPerSignIn || h.closing {
		return false
	}
	h.browsers[b] = true
	return true
}

// tabSockets returns the tab sockets whose tab match picks.
func (h *Hub) tabSockets(match func(*tabSocket) bool) []*browserSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []*browserSession
	for b := range h.browsers {
		if b.tab != nil && match(b.tab) {
			out = append(out, b)
		}
	}
	return out
}

// tabRekeyed is a re-key's teardown (ADR-0014 §4.1, §5.3): what an earlier
// key of the tab session opened, its sockets (4000: reconnect with the
// current key), its connections (revoked on the engine) and its read
// tokens, ends now.
func (h *Hub) tabRekeyed(tabID, jkt string) {
	old := func(id, k string) bool { return id == tabID && k != jkt }
	h.tabTeardown(old, wire.SignalingReconnect, "rekeyed")
}

// tabsEnded is an end's teardown (ADR-0014 §5.3), after the store recorded
// it: the tab sessions' read tokens are dropped, their connections revoked
// on the engines and their sockets closed 4001, at once.
func (h *Hub) tabsEnded(ts []store.TabSession) {
	if len(ts) == 0 {
		return
	}
	ended := map[string]bool{}
	for _, t := range ts {
		ended[t.ID] = true
	}
	h.tabTeardown(func(id, _ string) bool { return ended[id] }, wire.SignalingSessionEnded, "tab session ended")
}

func (h *Hub) tabTeardown(match func(tabID, jkt string) bool, code int, reason string) {
	h.tabs.mu.Lock()
	for k, x := range h.tabs.tokens {
		if match(x.tabID, x.jkt) {
			delete(h.tabs.tokens, k)
		}
	}
	h.tabs.mu.Unlock()
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.tabID != "" && match(c.tabID, c.jkt) {
			cs = append(cs, c)
		}
	}
	var socks []*browserSession
	for b := range h.browsers {
		if b.tab != nil && match(b.tab.id, b.tab.jkt) {
			socks = append(socks, b)
		}
	}
	h.mu.Unlock()
	h.revokeConns(context.Background(), cs, "revoked")
	for _, b := range socks {
		b.p.close(code, reason)
	}
}

// dropSessionTokens forgets the read tokens of a parent session's tab
// sessions (its sockets and connections go with the session's own).
func (h *Hub) dropSessionTokens(sid string) {
	h.tabs.mu.Lock()
	defer h.tabs.mu.Unlock()
	for k, x := range h.tabs.tokens {
		if x.sid == sid {
			delete(h.tabs.tokens, k)
		}
	}
}

// tabStillAllowed is a tab connection's part of the lease condition
// (ADR-0014 §5.2): its tab session usable and still under the key that
// made it. The parent session, user and access are stillAllowed's.
func (h *Hub) tabStillAllowed(ctx context.Context, tabID, jkt string) bool {
	if tabID == "" {
		return true
	}
	st, err := h.db.TabByID(ctx, tabID)
	if err != nil || st.JKT != jkt {
		return false
	}
	end, err := h.tabEnd(ctx, st)
	return err == nil && end == ""
}

// endTabs tears down the tab sessions the store ended. When the store
// failed, those it ended before the failure are torn down, and the rest
// still read as ended at their next call (tabEnd's own checks); the
// failure is logged.
func (h *Hub) endTabs(ts []store.TabSession, err error) {
	if err != nil {
		slog.Error("cp: ending tab sessions", "err", err)
	}
	h.tabsEnded(ts)
}
