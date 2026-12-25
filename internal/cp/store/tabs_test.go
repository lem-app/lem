// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

type tabWorld struct {
	db   *store.DB
	now  time.Time
	user string
}

func tabSetup(t *testing.T) *tabWorld {
	t.Helper()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	now := time.Unix(1_800_000_000, 0).UTC()
	u, _, _, err := db.SignInUser(context.Background(), store.Identity{Issuer: "https://i.test", Subject: "s"},
		store.Admission{Open: true}, "u_1", "t_1", "Personal", now)
	if err != nil {
		t.Fatal(err)
	}
	return &tabWorld{db: db, now: now, user: u.ID}
}

func tokenHash(s string) []byte { h := sha256.Sum256([]byte(s)); return h[:] }

func (w *tabWorld) session(t *testing.T, sid string) {
	t.Helper()
	if err := w.db.CreateSession(context.Background(), tokenHash(sid), store.Session{
		SID: sid, UserID: w.user, LastAuthAt: w.now, CreatedAt: w.now, LastSeenAt: w.now,
		IdleExpiresAt: w.now.Add(time.Hour), AbsoluteExpireAt: w.now.Add(24 * time.Hour),
	}, audit.Event{Type: audit.SignInSucceeded, ActorID: w.user}); err != nil {
		t.Fatal(err)
	}
}

func (w *tabWorld) open(t *testing.T, id, sid, host, jkt string) (store.TabSession, string, []store.TabSession, error) {
	t.Helper()
	return w.db.OpenTab(context.Background(), store.TabSession{
		ID: id, ParentSID: sid, UserID: w.user, MachineID: "m_1", ResourceID: "term_1", Host: host,
		JKT: jkt, PublicKey: []byte("pub-" + jkt), Copy: "allow",
	}, 0, w.now, audit.Event{Type: audit.TabOpened, ActorID: w.user, SessionSID: sid})
}

// The earlier key stays known, as not current; a key any row at the host held is
// refused.
func TestTabOpenRekeys(t *testing.T) {
	w := tabSetup(t)
	w.session(t, "sid_1")
	ctx := context.Background()
	a, rk, _, err := w.open(t, "tab_1", "sid_1", "tx.h", "k1")
	if err != nil || rk != "" || a.ID != "tab_1" {
		t.Fatalf("open %+v %v %v", a, rk, err)
	}
	b, rk, _, err := w.open(t, "tab_2", "sid_1", "tx.h", "k2")
	if err != nil || rk != "k1" || b.ID != "tab_1" {
		t.Fatalf("re-key %+v %v %v", b, rk, err)
	}
	st, pub, err := w.db.TabByKey(ctx, "tx.h", "k1")
	if err != nil || st.Current || string(pub) != "pub-k1" || st.ID != "tab_1" {
		t.Fatalf("old key %+v %q %v", st, pub, err)
	}
	st, pub, err = w.db.TabByKey(ctx, "tx.h", "k2")
	if err != nil || !st.Current || string(pub) != "pub-k2" || st.ParentRevoked || !st.UserActive {
		t.Fatalf("new key %+v %q %v", st, pub, err)
	}
	if _, _, err := w.db.TabByKey(ctx, "tx.h", "never"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown key %v", err)
	}
	if _, _, err := w.db.TabByKey(ctx, "ty.h", "k2"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("key at another host %v", err)
	}
	for _, k := range []string{"k1", "k2"} {
		if _, _, _, err := w.open(t, "tab_3", "sid_1", "tx.h", k); !errors.Is(err, store.ErrTabKeyKnown) {
			t.Fatalf("reused key %s: %v", k, err)
		}
	}
	w.session(t, "sid_2")
	c, rk, _, err := w.open(t, "tab_4", "sid_2", "tx.h", "k4")
	if err != nil || rk != "" || c.ID != "tab_4" {
		t.Fatalf("second parent %+v %v %v", c, rk, err)
	}
}

func TestTabCapReplacesOldest(t *testing.T) {
	w := tabSetup(t)
	w.session(t, "sid_1")
	for i := range store.TabsPerSession {
		if _, _, rep, err := w.open(t, fmt.Sprintf("tab_%02d", i), "sid_1", fmt.Sprintf("t%02d.h", i), "k"); err != nil || len(rep) != 0 {
			t.Fatalf("open %d: %v %v", i, rep, err)
		}
		w.now = w.now.Add(time.Second)
	}
	_, _, rep, err := w.open(t, "tab_new", "sid_1", "tnew.h", "k")
	if err != nil || len(rep) != 1 || rep[0].ID != "tab_00" {
		t.Fatalf("65th: %+v %v", rep, err)
	}
	st, err := w.db.TabByID(context.Background(), "tab_00")
	if err != nil || st.EndReason != store.TabReplaced || st.EndedAt == nil {
		t.Fatalf("replaced row %+v %v", st, err)
	}
}

// More shares than SQLite takes variables in one statement: the IDs go in chunks.
func TestTabEndsOfManyShares(t *testing.T) {
	w := tabSetup(t)
	ids := make([]string, 40000)
	for i := range ids {
		ids[i] = fmt.Sprintf("shr_%06d", i)
	}
	if _, err := w.db.EndTabsOfShares(context.Background(), ids, w.now); err != nil {
		t.Fatalf("40000 share IDs: %v", err)
	}
}

// Two browsers each end the other's session at once. Were the check and the ending two transactions,
// the second could fall between them, and nobody would be left signed in.
func TestOthersAtOnceLeaveOne(t *testing.T) {
	w := tabSetup(t)
	ctx := context.Background()
	w.session(t, "sid_a")
	w.session(t, "sid_b")
	revoked := audit.Event{Type: audit.SessionRevoked}
	defer store.RaceOthers(func() {
		// It cannot get the write lock while the first holds it.
		soon, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		if ended, err := w.db.RevokeOtherSessions(soon, w.user, "sid_b", w.now, revoked); err == nil {
			t.Errorf("the second got between the check and the write: %+v", ended)
		}
	})()
	ended, err := w.db.RevokeOtherSessions(ctx, w.user, "sid_a", w.now, revoked)
	if err != nil || len(ended) != 1 || ended[0].SID != "sid_b" {
		t.Fatalf("the first: %+v %v", ended, err)
	}
	if ended, err := w.db.RevokeOtherSessions(ctx, w.user, "sid_b", w.now, revoked); !errors.Is(err, store.ErrNotFound) || len(ended) != 0 {
		t.Fatalf("the second, when its turn came: %+v %v", ended, err)
	}
}

// A session past either of its ends has no say, whether or not a sweep marked it yet.
func TestOthersFromAnExpiredSession(t *testing.T) {
	for column, name := range map[string]string{"idle_expires_at": "idle", "absolute_expires_at": "absolute"} {
		t.Run(name, func(t *testing.T) {
			w := tabSetup(t)
			ctx := context.Background()
			w.session(t, "sid_a")
			w.session(t, "sid_b")
			if _, err := w.db.SQL().Exec(`UPDATE sessions SET idle_expires_at = ?, absolute_expires_at = ? WHERE sid = 'sid_a'`,
				w.now.Add(time.Hour).Unix(), w.now.Add(time.Hour).Unix()); err != nil {
				t.Fatal(err)
			}
			if _, err := w.db.SQL().Exec(`UPDATE sessions SET `+column+` = ? WHERE sid = 'sid_a'`, w.now.Unix()); err != nil {
				t.Fatal(err)
			}
			ended, err := w.db.RevokeOtherSessions(ctx, w.user, "sid_a", w.now, audit.Event{Type: audit.SessionRevoked})
			if !errors.Is(err, store.ErrNotFound) || len(ended) != 0 {
				t.Fatalf("ended %+v %v", ended, err)
			}
		})
	}
}

// Written in the transaction that revokes the parent.
func TestTabEndsWithParent(t *testing.T) {
	w := tabSetup(t)
	ctx := context.Background()
	for i, sid := range []string{"sid_a", "sid_b", "sid_c"} {
		w.session(t, sid)
		if _, _, _, err := w.open(t, "tab_"+sid, sid, fmt.Sprintf("t%d.h", i), "k"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := w.db.RevokeSession(ctx, tokenHash("sid_a"), w.now, audit.Event{Type: audit.SessionRevoked}); err != nil {
		t.Fatal(err)
	}
	if st, _ := w.db.TabByID(ctx, "tab_sid_a"); st.EndReason != store.TabSignedOut || !st.ParentRevoked {
		t.Fatalf("sign-out: %+v", st)
	}
	w.now = w.now.Add(2 * time.Hour)
	if _, err := w.db.EndStaleSessions(ctx, w.now); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"tab_sid_b", "tab_sid_c"} {
		if st, _ := w.db.TabByID(ctx, id); st.EndReason != store.TabExpired {
			t.Fatalf("expiry %s: %+v", id, st)
		}
	}
	w.session(t, "sid_d")
	if _, _, _, err := w.open(t, "tab_d", "sid_d", "td.h", "k"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.RevokeUserSessions(ctx, w.user, w.now, audit.Event{Type: audit.SessionRevoked}); err != nil {
		t.Fatal(err)
	}
	if st, _ := w.db.TabByID(ctx, "tab_d"); st.EndReason != store.TabSignedOut {
		t.Fatalf("revoke user: %+v", st)
	}
	for _, sid := range []string{"sid_mine", "sid_other"} {
		w.session(t, sid)
		if _, _, _, err := w.open(t, "tab_"+sid, sid, sid+".h", "k"); err != nil {
			t.Fatal(err)
		}
	}
	ended, err := w.db.RevokeOtherSessions(ctx, w.user, "sid_mine", w.now, audit.Event{Type: audit.SessionRevoked})
	if err != nil || len(ended) != 1 || ended[0].SID != "sid_other" {
		t.Fatalf("others: %+v %v", ended, err)
	}
	if st, _ := w.db.TabByID(ctx, "tab_sid_other"); st.EndReason != store.TabSignedOut {
		t.Fatalf("another session's tab: %+v", st)
	}
	if st, _ := w.db.TabByID(ctx, "tab_sid_mine"); st.EndReason != "" {
		t.Fatalf("a tab of the session that asked ended: %+v", st)
	}
	// The ended session's own request was already past the cookie check, or is over, or is nobody's.
	for _, keep := range []string{"sid_other", "sid_none", ""} {
		if ended, err := w.db.RevokeOtherSessions(ctx, w.user, keep, w.now, audit.Event{Type: audit.SessionRevoked}); !errors.Is(err, store.ErrNotFound) || len(ended) != 0 {
			t.Fatalf("asked by %q: %+v %v", keep, ended, err)
		}
	}
	if ended, err := w.db.RevokeOtherSessions(ctx, "u_nobody", "sid_mine", w.now, audit.Event{Type: audit.SessionRevoked}); !errors.Is(err, store.ErrNotFound) || len(ended) != 0 {
		t.Fatalf("another user's session: %+v %v", ended, err)
	}
	if ended, err := w.db.RevokeOtherSessions(ctx, w.user, "sid_mine", w.now, audit.Event{Type: audit.SessionRevoked}); err != nil || len(ended) != 0 {
		t.Fatalf("the session that asked did not outlive the refusals: %+v %v", ended, err)
	}
	w.session(t, "sid_e")
	if _, _, _, err := w.open(t, "tab_e", "sid_e", "te.h", "k"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.RevokeAllSessions(ctx, w.now, audit.Event{Type: audit.SessionRevoked}); err != nil {
		t.Fatal(err)
	}
	if st, _ := w.db.TabByID(ctx, "tab_e"); st.EndReason != store.TabSignedOut {
		t.Fatalf("revoke all: %+v", st)
	}
	if _, _, _, err := w.open(t, "tab_x", "sid_e", "tx2.h", "k9"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("open under revoked parent: %v", err)
	}
}

// Kept so a tab loaded later still learns why it ended.
func TestEndedTabKeptThirtyDays(t *testing.T) {
	w := tabSetup(t)
	ctx := context.Background()
	w.session(t, "sid_1")
	if _, _, _, err := w.open(t, "tab_1", "sid_1", "t1.h", "k"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.EndTabs(ctx, []string{"tab_1"}, store.TabGone, w.now); err != nil {
		t.Fatal(err)
	}
	prune := func(now time.Time) {
		t.Helper()
		if _, err := w.db.PruneTabs(ctx, now.Add(-store.TabRetention)); err != nil {
			t.Fatal(err)
		}
	}
	prune(w.now.Add(30*24*time.Hour - time.Second))
	if st, err := w.db.TabByID(ctx, "tab_1"); err != nil || st.EndReason != store.TabGone {
		t.Fatalf("a second short of 30 days after its end: %q %v, want the row kept, ended %q", st.EndReason, err, store.TabGone)
	}
	prune(w.now.Add(30*24*time.Hour + time.Second))
	if _, err := w.db.TabByID(ctx, "tab_1"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("30 days after its end: %v, want the row pruned", err)
	}
}

// The schema refuses copy on for a guest's row.
func TestTabCopyAndEndings(t *testing.T) {
	w := tabSetup(t)
	ctx := context.Background()
	w.session(t, "sid_1")
	if _, _, _, err := w.open(t, "tab_1", "sid_1", "t1.h", "k"); err != nil {
		t.Fatal(err)
	}
	if ids, err := w.db.LowerTabCopy(ctx, "sid_1", "m_1", "ask", w.now); err != nil || len(ids) != 1 {
		t.Fatalf("lower to ask %v %v", ids, err)
	}
	if ids, err := w.db.LowerTabCopy(ctx, "sid_1", "m_1", "ask", w.now); err != nil || len(ids) != 0 {
		t.Fatalf("ask again %v %v", ids, err)
	}
	if _, err := w.db.LowerTabCopy(ctx, "sid_1", "m_1", "allow", w.now); err == nil {
		t.Fatal("raised to allow")
	}
	if st, _ := w.db.TabByID(ctx, "tab_1"); st.Copy != "ask" {
		t.Fatalf("copy %q", st.Copy)
	}
	_, _, _, err := w.db.OpenTab(ctx, store.TabSession{ID: "tab_g", ParentSID: "sid_1", UserID: w.user, MachineID: "m_1",
		ResourceID: "term_1", ShareID: "sh_1", Host: "tg.h", JKT: "kg", PublicKey: []byte("p"), Copy: "ask"},
		0, w.now, audit.Event{Type: audit.TabOpened, ActorID: w.user})
	if err == nil {
		t.Fatal("a guest's tab stored with copy on")
	}
	if _, _, _, err := w.db.OpenTab(ctx, store.TabSession{ID: "tab_g", ParentSID: "sid_1", UserID: w.user, MachineID: "m_1",
		ResourceID: "term_1", ShareID: "sh_1", Host: "tg.h", JKT: "kg", PublicKey: []byte("p"), Copy: "off"},
		0, w.now, audit.Event{Type: audit.TabOpened, ActorID: w.user}); err != nil {
		t.Fatal(err)
	}
	ended, err := w.db.EndTabsOfShares(ctx, []string{"sh_1"}, w.now)
	if err != nil || len(ended) != 1 || ended[0].ID != "tab_g" {
		t.Fatalf("share ended %+v %v", ended, err)
	}
	ended, err = w.db.EndTabsOfMachine(ctx, "m_1", w.now)
	if err != nil || len(ended) != 1 || ended[0].ID != "tab_1" || ended[0].EndReason != store.TabGone {
		t.Fatalf("machine gone %+v %v", ended, err)
	}
	if n, err := w.db.PruneTabs(ctx, w.now); err != nil || n != 0 {
		t.Fatalf("prune early %d %v", n, err)
	}
	if n, err := w.db.PruneTabs(ctx, w.now.Add(time.Second)); err != nil || n != 2 {
		t.Fatalf("prune %d %v", n, err)
	}
	if _, _, err := w.db.TabByKey(ctx, "t1.h", "k"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("key after prune %v", err)
	}
}
