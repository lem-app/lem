// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package turn_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base32"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/turn"
)

const secret = "turn-secret-0123456789abcdef0123456789"

// Lem's ID form (internal/cp/token: "u_" + 26 Crockford).
const (
	alice = "u_01J00000000000000000000ALC"
	bob   = "u_01J00000000000000000000B0B"
)

// The relay meter's grammar for the username.
var usernameRe = regexp.MustCompile(`^(\d+):([a-z2-7]{16})$`)

func mint(t *testing.T, m *turn.Minter, user, machine string) (expiry int64, handle string) {
	t.Helper()
	return mintIn(t, m, user, machine, turn.Own)
}

func mintIn(t *testing.T, m *turn.Minter, user, machine string, pool turn.Pool) (expiry int64, handle string) {
	t.Helper()
	ice, err := m.ICEServers(user, machine, pool)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range ice {
		if s.Username == "" {
			continue
		}
		g := usernameRe.FindStringSubmatch(s.Username)
		if g == nil {
			t.Fatalf("username %q is not <expiry>:<16 base32>", s.Username)
		}
		if s.Credential != turn.Credential(secret, s.Username) {
			t.Fatalf("credential %q for %q", s.Credential, s.Username)
		}
		expiry, _ = strconv.ParseInt(g[1], 10, 64)
		return expiry, g[2]
	}
	t.Fatalf("no TURN entry in %+v", ice)
	return 0, ""
}

// coturn's user-quota keys on the username minus its timestamp: a
// per-connection suffix would give every harvested credential its own quota.
func TestHandleIsPerUser(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478?transport=udp"}, Secret: secret, TTL: 10 * time.Minute},
		func() time.Time { return now })
	e1, a1 := mint(t, m, alice, "m_one")
	now = now.Add(7 * time.Minute)
	e2, a2 := mint(t, m, alice, "m_two")
	_, b1 := mint(t, m, bob, "m_one")
	if a1 != a2 {
		t.Fatalf("one user's connections have handles %q and %q", a1, a2)
	}
	if e2-e1 != 7*60 {
		t.Fatalf("expiries %d, %d: want each mint's own", e1, e2)
	}
	if a1 == b1 {
		t.Fatalf("alice and bob share the handle %q", a1)
	}
	if a1 != turn.Handle(secret, alice) || b1 != turn.Handle(secret, bob) {
		t.Fatal("the minted handle is not Handle(secret, user)")
	}
	// 80 bits: a collision here means a derivation that ignores most of the ID.
	seen := map[string]string{}
	for i := 0; i < 5000; i++ {
		u := "u_01J" + strings.Repeat("0", 17) + strconv.FormatInt(int64(100000+i), 10)[:6]
		h := turn.Handle(secret, u)
		if o, ok := seen[h]; ok {
			t.Fatalf("%s and %s share the handle %s", o, u, h)
		}
		seen[h] = u
	}
}

func TestHandleHidesTheUserID(t *testing.T) {
	h := turn.Handle(secret, alice)
	if len(h) != turn.HandleLen || !regexp.MustCompile(`^[a-z2-7]{16}$`).MatchString(h) {
		t.Fatalf("handle %q", h)
	}
	if turn.Handle("another-secret-0123456789abcdef0123", alice) == h {
		t.Fatal("the handle does not depend on the secret, so anyone can compute it from the ID")
	}
	lower := strings.ToLower(alice)
	for i := 0; i+4 <= len(lower); i++ {
		if strings.Contains(h, lower[i:i+4]) {
			t.Fatalf("handle %q contains %q of the user ID", h, lower[i:i+4])
		}
	}
	for _, enc := range []*base32.Encoding{base32.StdEncoding, base32.HexEncoding} {
		plain := strings.ToLower(enc.WithPadding(base32.NoPadding).EncodeToString([]byte(alice)))
		if strings.HasPrefix(plain, h) || strings.Contains(plain, h[:8]) {
			t.Fatalf("handle %q is a base32 encoding of the user ID", h)
		}
	}
	k := hmac.New(sha256.New, []byte(secret))
	k.Write([]byte("lem relay handle v1"))
	mac := hmac.New(sha256.New, k.Sum(nil))
	mac.Write([]byte(alice))
	want := strings.ToLower(base32.StdEncoding.EncodeToString(mac.Sum(nil)))[:16]
	if h != want {
		t.Fatalf("Handle = %q, want %q", h, want)
	}
}

func TestNoSecretNoHandle(t *testing.T) {
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478"}, TTL: time.Minute}, nil)
	for _, pool := range turn.Pools {
		ice, err := m.ICEServers(alice, "m", pool)
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range ice {
			if s.Username != "" || s.Credential != "" {
				t.Fatalf("minted without a secret: %+v", s)
			}
		}
	}
}

// A hostile shared app holding every credential it is given must fill only
// the shared pool, apart from the user's own connections.
func TestSharedHandle(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478?transport=udp"}, Secret: secret, TTL: 10 * time.Minute},
		func() time.Time { return now })
	_, own := mintIn(t, m, alice, "m_one", turn.Own)
	_, sh1 := mintIn(t, m, alice, "m_one", turn.Shared)
	now = now.Add(5 * time.Minute)
	_, sh2 := mintIn(t, m, alice, "m_other", turn.Shared)
	_, bobOwn := mintIn(t, m, bob, "m_one", turn.Own)
	_, bobShared := mintIn(t, m, bob, "m_one", turn.Shared)
	if own == sh1 {
		t.Fatalf("alice's own and shared connections share the handle %q: one user-quota for both", own)
	}
	if sh1 != sh2 {
		t.Fatalf("alice's shared connections have handles %q and %q: a quota per share", sh1, sh2)
	}
	if own != turn.Handle(secret, alice) || sh1 != turn.SharedHandle(secret, alice) {
		t.Fatal("the minted handles are not Handle and SharedHandle")
	}
	if turn.PoolHandle(secret, alice, turn.Own) != own || turn.PoolHandle(secret, alice, turn.Shared) != sh1 {
		t.Fatal("PoolHandle is not the pool's handle")
	}
	all := map[string]bool{own: true, sh1: true, bobOwn: true, bobShared: true}
	if len(all) != 4 {
		t.Fatalf("two of alice's and bob's handles coincide: %q %q %q %q", own, sh1, bobOwn, bobShared)
	}
	if turn.SharedHandle("another-secret-0123456789abcdef0123", alice) == sh1 {
		t.Fatal("the shared handle does not depend on the secret")
	}
	owns := map[string]bool{}
	for i := 0; i < 5000; i++ {
		owns[turn.Handle(secret, "u_01J"+strings.Repeat("0", 17)+strconv.Itoa(100000+i))] = true
	}
	for i := 0; i < 5000; i++ {
		if owns[turn.SharedHandle(secret, "u_01J"+strings.Repeat("0", 17)+strconv.Itoa(100000+i))] {
			t.Fatal("a shared handle is some user's own handle")
		}
	}
	k := hmac.New(sha256.New, []byte(secret))
	k.Write([]byte("lem relay shared handle v1"))
	mac := hmac.New(sha256.New, k.Sum(nil))
	mac.Write([]byte(alice))
	if want := strings.ToLower(base32.StdEncoding.EncodeToString(mac.Sum(nil)))[:16]; sh1 != want {
		t.Fatalf("SharedHandle = %q, want %q", sh1, want)
	}
	for _, bad := range []turn.Pool{"visitor", ""} {
		if _, err := m.ICEServers(alice, "m_one", bad); err == nil {
			t.Fatalf("a mint under the pool %q", bad)
		}
	}
}

// A shared app can make its guest's runtime mint on cue (a frame that reports
// failed, so auto falls back to relay); that must spend shared mints only.
func TestMintLimitPerPool(t *testing.T) {
	for _, c := range []struct{ spent, other turn.Pool }{{turn.Shared, turn.Own}, {turn.Own, turn.Shared}} {
		m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute}, nil)
		for i := 0; i < turn.MintsPerUser; i++ {
			// A machine each, so every one is a new credential and only the per-user limit is reached.
			if _, err := m.ICEServers(alice, "m_"+strconv.Itoa(i), c.spent); err != nil {
				t.Fatalf("%s mint %d: %v", c.spent, i, err)
			}
		}
		if _, err := m.ICEServers(alice, "m_new", c.spent); err != turn.ErrLimited {
			t.Fatalf("over the %s pool's mint limit: %v", c.spent, err)
		}
		if _, err := m.ICEServers(alice, "m_9", c.other); err != nil {
			t.Fatalf("with alice's %s mints spent, her %s pool's mint: %v", c.spent, c.other, err)
		}
		if _, err := m.ICEServers(bob, "m_9", c.spent); err != nil {
			t.Fatalf("another user: %v", err)
		}
	}
}

// Every guest asks for a new credential as soon as the last one is no longer handed out again.
func TestGuestsMintsNeverSpendTheOwners(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	now := start
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute},
		func() time.Time { return now })
	minted := 0
	for ; now.Sub(start) < turn.MintWindow; now = now.Add(31 * time.Second) {
		for g := range 7 {
			if _, err := m.ICEServers("u_guest_"+strconv.Itoa(g), "m_shared", turn.Shared); err == nil {
				minted++
			} else if err != turn.ErrLimited {
				t.Fatal(err)
			}
		}
	}
	now = start.Add(turn.MintWindow - time.Second)
	if minted != turn.MintsPerMachine {
		t.Errorf("seven guests minted %d in one window, want the machine's %d", minted, turn.MintsPerMachine)
	}
	if _, err := m.ICEServers(alice, "m_shared", turn.Own); err != nil {
		t.Errorf("the owner's mint: %v", err)
	}
}

func TestAMintTheMachineRefusesIsNotTheUsers(t *testing.T) {
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute}, nil)
	for i := range turn.MintsPerMachine {
		relayEntry(t, m, "u_other_"+strconv.Itoa(i), "m_full", turn.Shared)
	}
	for range turn.MintsPerUser {
		if _, err := m.ICEServers(bob, "m_full", turn.Shared); err != turn.ErrLimited {
			t.Fatalf("at the machine's limit: %v", err)
		}
	}
	if n := m.Minted(bob, turn.Shared); n != 0 {
		t.Errorf("%d refused mints counted as the user's", n)
	}
	relayEntry(t, m, bob, "m_other", turn.Shared)
}

// One machine that asks without end spends its own mints, and no other machine's nor its owner's.
func TestAMachinesMintsAreItsOwn(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute}, func() time.Time { return now })
	limited := func() bool {
		_, err := m.ICEServers(alice, "m_asks", turn.Machines)
		if err != nil && err != turn.ErrLimited {
			t.Fatal(err)
		}
		return err != nil
	}
	for i := range turn.MintsPerMachine {
		relayEntry(t, m, "u_"+strconv.Itoa(i), "m_asks", turn.Machines) // a user each, for a new credential each
	}
	if !limited() {
		t.Fatalf("past %d mints", turn.MintsPerMachine)
	}
	if d := m.LimitedFor(alice, "m_asks", turn.Machines); d <= 0 || d > turn.MintWindow {
		t.Errorf("it is told to wait %v", d)
	}
	username, _ := relayEntry(t, m, alice, "m_other", turn.Machines)
	if _, h, _ := strings.Cut(username, ":"); h != turn.MachinesHandle(secret, alice) || h == turn.Handle(secret, alice) || h == turn.SharedHandle(secret, alice) {
		t.Errorf("the handle %s is not one of the machines' alone", h)
	}
	relayEntry(t, m, alice, "m_asks", turn.Own)
	relayEntry(t, m, alice, "m_asks", turn.Shared)
	for i := range turn.MintsPerUser {
		relayEntry(t, m, alice, "m_"+strconv.Itoa(i), turn.Machines)
	}
}

func relayEntry(t *testing.T, m *turn.Minter, user, machine string, pool turn.Pool) (username, credential string) {
	t.Helper()
	ice, err := m.ICEServers(user, machine, pool)
	if err != nil {
		t.Fatalf("%s on %s (%s): %v", user, machine, pool, err)
	}
	for _, s := range ice {
		if s.Username != "" {
			return s.Username, s.Credential
		}
	}
	t.Fatalf("no TURN entry in %+v", ice)
	return "", ""
}

// A dozen panes after a laptop wake: each pane's connection fails six restart rounds, 5 s apart,
// then the dashboard reconnects it three times; a second wake follows within the same window.
// Minted once per connection and round that is 240 credentials, past the ceiling of 90.
func TestADozenPanesStayFarUnderTheCeiling(t *testing.T) {
	for _, ttl := range []time.Duration{time.Minute, 10 * time.Minute} {
		start := time.Unix(1_800_000_000, 0)
		now := start
		m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478?transport=udp"}, Secret: secret, TTL: ttl},
			func() time.Time { return now })
		handed := 0
		for _, wake := range []time.Duration{0, 4 * time.Minute} {
			now = start.Add(wake)
			for round := 0; round < 1+6+3; round++ {
				for pane := 0; pane < 12; pane++ {
					relayEntry(t, m, alice, "m_laptop", turn.Own)
					handed++
				}
				now = now.Add(5 * time.Second)
			}
		}
		got := m.Minted(alice, turn.Own)
		if handed != 240 || got > 6 {
			t.Fatalf("ttl %s: %d credentials handed out took %d mints, want at most 6 (ceiling %d)", ttl, handed, got,
				turn.MintsPerUser)
		}
	}
}

// coturn checks the expiry when an allocation starts: a credential with too little left could
// fail a slow end, so one near its expiry is replaced, and reuse never moves an expiry.
func TestACredentialNearExpiryIsReplaced(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	now := start
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute},
		func() time.Time { return now })
	first, cred := relayEntry(t, m, alice, "m_one", turn.Own)
	now = start.Add(30 * time.Second)
	if u, c := relayEntry(t, m, alice, "m_one", turn.Own); u != first || c != cred {
		t.Fatalf("30 s of 60 left: got %q, want %q handed out again", u, first)
	}
	now = start.Add(31 * time.Second)
	second, _ := relayEntry(t, m, alice, "m_one", turn.Own)
	if second == first {
		t.Fatalf("29 s of 60 left: %q handed out again", first)
	}
	exp, _ := strconv.ParseInt(strings.SplitN(second, ":", 2)[0], 10, 64)
	if exp != now.Add(time.Minute).Unix() {
		t.Fatalf("the new credential expires at %d, want %d", exp, now.Add(time.Minute).Unix())
	}
	if n := m.Minted(alice, turn.Own); n != 2 {
		t.Fatalf("%d mints counted, want 2", n)
	}
	for i := 0; i < 200; i++ {
		now = start.Add(31*time.Second + time.Duration(i)*700*time.Millisecond)
		u, _ := relayEntry(t, m, alice, "m_one", turn.Own)
		exp, _ := strconv.ParseInt(strings.SplitN(u, ":", 2)[0], 10, 64)
		if left := time.Unix(exp, 0).Sub(now); left < 30*time.Second || left > time.Minute {
			t.Fatalf("at +%s a credential with %s left", now.Sub(start), left)
		}
	}
}

// Reuse is per user, pool and machine: two users, a guest's shared pool and the owner's own, or one
// user's connections to two owners' machines never get one credential.
func TestReuseNeverCrossesUsersPoolsOrMachines(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: 10 * time.Minute},
		func() time.Time { return now })
	seen := map[string]string{}
	for _, c := range []struct {
		user, machine string
		pool          turn.Pool
	}{{alice, "m_one", turn.Own}, {bob, "m_one", turn.Own}, {bob, "m_one", turn.Shared},
		{alice, "m_one", turn.Shared}, {bob, "m_two", turn.Shared}} {
		// A second apart: two mints in one second for one handle are one username, as they always were.
		now = now.Add(time.Second)
		name := c.user + "/" + c.machine + "/" + string(c.pool)
		u, cred := relayEntry(t, m, c.user, c.machine, c.pool)
		if o, ok := seen[cred]; ok {
			t.Fatalf("%s and %s were handed one credential", o, name)
		}
		seen[cred] = name
		if again, _ := relayEntry(t, m, c.user, c.machine, c.pool); again != u {
			t.Fatalf("%s: %q then %q", name, u, again)
		}
		if _, h, _ := strings.Cut(u, ":"); h != turn.PoolHandle(secret, c.user, c.pool) {
			t.Fatalf("%s: handle %q", name, h)
		}
	}
}

// A refusal tells the caller only about their own mints: the machine's window holds other people's,
// so a refusal there gets a fixed wait, whenever theirs age out.
func TestLimitedForTellsOnlyTheCallersOwnWindow(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	now := start
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute},
		func() time.Time { return now })
	for i := 0; i < turn.MintsPerMachine; i++ {
		now = start.Add(time.Duration(i) * time.Second)
		relayEntry(t, m, "u_other_"+strconv.Itoa(i), "m_shared", turn.Shared)
	}
	now = start.Add(3 * time.Minute)
	if _, err := m.ICEServers(alice, "m_shared", turn.Shared); err != turn.ErrLimited {
		t.Fatalf("at the machine's limit: %v", err)
	}
	if d := m.LimitedFor(alice, "m_shared", turn.Shared); d != turn.MachineLimitedWait {
		t.Fatalf("refused by the machine's limit: told %s, want the fixed %s", d, turn.MachineLimitedWait)
	}
	now = start.Add(4 * time.Minute)
	if d := m.LimitedFor(alice, "m_shared", turn.Shared); d != turn.MachineLimitedWait {
		t.Fatalf("a minute on, told %s: it moves with other people's mints", d)
	}

	for i := 0; i < turn.MintsPerUser; i++ {
		relayEntry(t, m, bob, "m_bob_"+strconv.Itoa(i), turn.Own)
	}
	now = now.Add(time.Minute)
	if _, err := m.ICEServers(bob, "m_bob_new", turn.Own); err != turn.ErrLimited {
		t.Fatalf("at bob's limit: %v", err)
	}
	if d := m.LimitedFor(bob, "m_bob_new", turn.Own); d != 9*time.Minute {
		t.Fatalf("refused by bob's own limit: told %s, want 9m", d)
	}
}

// Expired credentials leave as new ones are minted, so the map holds no more than one lifetime's.
func TestExpiredCredentialsAreForgotten(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	now := start
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute},
		func() time.Time { return now })
	for i := 0; i < 600; i++ {
		now = start.Add(time.Duration(i) * time.Second)
		relayEntry(t, m, "u_"+strconv.Itoa(i), "m_"+strconv.Itoa(i), turn.Own)
		if n := m.Held(); n > 61 {
			t.Fatalf("after %d s, %d credentials held", i, n)
		}
	}
}
