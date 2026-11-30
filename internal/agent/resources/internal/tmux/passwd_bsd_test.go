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

package tmux

import (
	"context"
	"errors"
	"testing"
	"time"
)

// `id -P` as the spike recorded it (ADR-0008 §4.1, runs S1 and S2): the
// runner user, and a second user with zsh.
func TestParseMasterPasswd(t *testing.T) {
	a, err := parseMasterPasswd([]byte("runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash\n"), 501)
	if err != nil || a != (Account{UID: 501, Home: "/Users/runner", Shell: "/bin/bash"}) {
		t.Fatalf("%+v %v", a, err)
	}
	a, err = parseMasterPasswd([]byte("lemspike2:********:502:20::0:0:Lem Spike Two:/Users/lemspike2:/bin/zsh\n"), 502)
	if err != nil || a.Home != "/Users/lemspike2" || a.Shell != "/bin/zsh" {
		t.Fatalf("%+v %v", a, err)
	}
	// id prints gecos (the Full Name) raw, and a Full Name may hold ':'
	// (review macos-runtime-1 S1): home and shell are the last two fields.
	for _, line := range []string{
		"blake:********:501:20::0:0:Blake: work:/Users/blake:/bin/zsh\n",
		"blake:********:501:20::0:0:Dr. X: Lab: B:/Users/blake:/bin/zsh\n",
		"blake:********:501:20::0:0::/Users/blake:/bin/zsh\n",
		"blake:********:501:20::0:0:::/Users/blake:/bin/zsh\n",
	} {
		a, err := parseMasterPasswd([]byte(line), 501)
		if err != nil || a != (Account{UID: 501, Home: "/Users/blake", Shell: "/bin/zsh"}) {
			t.Errorf("%q: %+v %v", line, a, err)
		}
	}
	for _, bad := range []string{
		"",
		"\n",
		"runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash",          // no newline: cut short
		"runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash\nx\n",     // two lines
		"runner:********:502:20::0:0:Anka:/Users/runner:/bin/bash\n",        // another uid
		"runner:********:501x:20::0:0:Anka:/Users/runner:/bin/bash\n",       // not a number
		"runner:x:501:20:Anka:/Users/runner:/bin/bash\n",                    // 7 fields (Linux passwd)
		"runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash:extra\n",  // 11 fields
		"runner:********:501:20::0:0:Anka:Users/runner:/bin/bash\n",         // relative home
		"runner:********:501:20::0:0:Anka:/Users/runner:bash\n",             // relative shell
		"runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash\r\n",      // CR
		"runner:********:501:20::0:0:An\x00ka:/Users/runner:/bin/bash\n",    // NUL
		"runner:********:501:20::0:0:Anka:/Users/runner:\n",                 // no shell
		"runner:********:4294967797:20::0:0:Anka:/Users/runner:/bin/bash\n", // past uint32
		"runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash\n\n",      // trailing blank line
		"runner:********:501:20::0:0:Anka::/bin/bash\n",                     // empty home
		"runner:********:501:20::0:Anka:/Users/runner:/bin/bash\n",          // 9 fields
		"runner:********:501:staff::0:0:Anka:/Users/runner:/bin/bash\n",     // gid not a number
		"runner:********:501:20::x:0:Anka:/Users/runner:/bin/bash\n",        // change not a number
		"runner:********:501:20::0:x:Anka:/Users/runner:/bin/bash\n",        // expire not a number
		"501:********:502:20::0:0:a user named 501:/Users/501:/bin/zsh\n",   // id -P 501 found a user named 501
	} {
		if a, err := parseMasterPasswd([]byte(bad), 501); err == nil {
			t.Errorf("accepted %q: %+v", bad, a)
		}
	}
}

// lookupAccountBSD: id -P first; when it fails or prints no entry for the
// uid, the home from the user database by uid, with /bin/zsh; when both
// fail, an error. Every path is bounded by ctx.
func TestLookupAccountBSD(t *testing.T) {
	const good = "runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash\n"
	idOut := func(s string, err error) func(context.Context) ([]byte, error) {
		return func(context.Context) ([]byte, error) { return []byte(s), err }
	}
	home := func(h string, u uint32, err error) func(uint32) (string, uint32, error) {
		return func(uint32) (string, uint32, error) { return h, u, err }
	}
	noHome := home("", 0, errors.New("must not be asked"))
	ctx := context.Background()
	if a, err := lookupAccountBSD(ctx, 501, idOut(good, nil), noHome); err != nil || a.Shell != "/bin/bash" {
		t.Fatalf("id -P: %+v %v", a, err)
	}
	fallback := Account{UID: 501, Home: "/Users/runner", Shell: fallbackShell}
	for name, idP := range map[string]func(context.Context) ([]byte, error){
		"id -P fails (directory offline)": idOut("", errors.New("exit status 1")),
		"a user named 501":                idOut("501:********:502:20::0:0:x:/Users/501:/bin/zsh\n", nil),
		"garbage":                         idOut("garbage\n", nil),
	} {
		a, err := lookupAccountBSD(ctx, 501, idP, home("/Users/runner", 501, nil))
		if err != nil || a != fallback {
			t.Errorf("%s: %+v %v", name, a, err)
		}
	}
	bad := idOut("", errors.New("exit status 1"))
	for name, h := range map[string]func(uint32) (string, uint32, error){
		"database fails":      home("", 0, errors.New("unknown userid 501")),
		"database: other uid": home("/Users/other", 502, nil),
		"database: relative":  home("Users/runner", 501, nil),
		"database: empty":     home("", 501, nil),
	} {
		if a, err := lookupAccountBSD(ctx, 501, bad, h); err == nil {
			t.Errorf("%s: accepted %+v", name, a)
		}
	}
	// A hung directory: the lookup gives up with ctx.
	hang := make(chan struct{})
	defer close(hang)
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := lookupAccountBSD(short, 501, bad, func(uint32) (string, uint32, error) { <-hang; return "/Users/runner", 501, nil })
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 5*time.Second {
		t.Fatalf("hung directory: %v after %v", err, time.Since(start))
	}
}

func TestParseBootSessionUUID(t *testing.T) {
	const s1 = "0D2444FC-8BAB-4C97-B82E-60A3CDC37283" // run S1
	if got, err := parseBootSessionUUID(s1); err != nil || got != s1 {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := parseBootSessionUUID("0d2444fc-8bab-4c97-b82e-60a3cdc37283"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "0D2444FC8BAB4C97B82E60A3CDC37283", "0D2444FC-8BAB-4C97-B82E-60A3CDC3728", "0D2444FC-8BAB-4C97-B82E-60A3CDC37283\n", "0D2444FC-8BAB-4C97-B82E-60A3CDC3728G", "0D2444FC+8BAB-4C97-B82E-60A3CDC37283"} {
		if _, err := parseBootSessionUUID(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}
