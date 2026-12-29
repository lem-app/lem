// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/canary"
	"github.com/lem-app/lem/internal/cp/store"
)

func TestMigration23LeavesNoReadableName(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	if err := store.Migrate(ctx, old, store.Migrations()[:22]); err != nil {
		t.Fatal(err)
	}
	const earlier, last, broken = "canary-earlier-7731", "canary-last-90e2", "canary-broken-5f1c"
	put := func(machine, resources string) {
		t.Helper()
		if _, err := old.Exec(`UPDATE inventories SET resources = ? WHERE machine_id = ?`, resources, machine); err != nil {
			t.Fatal(err)
		}
	}
	list := func(label string) string {
		return `[{"ref":{"kind":"terminal","id":"` + term1 + `"},"label":"` + label + `","created_at":1767225600123,"state":"running"},` +
			`{"ref":{"kind":"app","id":"` + app1 + `"},"label":"` + label + `","name":"c2VhbGVk","upstream":{"kind":"http","port":5173,"family":"v4"}}]`
	}
	// Longer than what follows, so that pages of it are left free.
	put("m_0", list(strings.Repeat(earlier, 2000)))
	put("m_0", list(last))
	put("m_2", `[{"label":"`+broken+`"`)
	kept := func() map[string][]byte {
		t.Helper()
		files, err := filepath.Glob(path + "*")
		if err != nil {
			t.Fatal(err)
		}
		out := map[string][]byte{}
		for _, f := range files {
			b, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			out[filepath.Base(f)] = b
		}
		return out
	}
	for _, name := range []string{earlier, last, broken} {
		if len(canary.In(kept(), name)) == 0 {
			t.Fatalf("the search does not find %q before the migration", name)
		}
	}

	db := open(t, path)
	for _, name := range []string{earlier, last, broken} {
		if in := canary.In(kept(), name); len(in) != 0 {
			t.Errorf("%q is still in %v", name, in)
		}
	}
	want := strings.Replace(strings.Replace(list(last), last, "Terminal", 1), last, "App", 1)
	for machine, want := range map[string]string{"m_0": want, "m_2": "[]"} {
		if inv, err := db.InventoryOf(ctx, machine); err != nil || string(inv.Resources) != want {
			t.Errorf("%s: %s %v, want %s", machine, inv.Resources, err, want)
		}
	}
}
