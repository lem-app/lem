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

import "testing"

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
	} {
		if a, err := parseMasterPasswd([]byte(bad), 501); err == nil {
			t.Errorf("accepted %q: %+v", bad, a)
		}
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
