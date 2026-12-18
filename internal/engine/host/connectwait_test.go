// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// timeToOpen is how long after the browser's answer its data channel opened.
func timeToOpen(t *testing.T, b *browser) time.Duration {
	t.Helper()
	select {
	case <-b.answered:
	case err := <-b.verifyErr:
		t.Fatalf("browser: %v", err)
	case <-time.After(waitLong):
		t.Fatal("no answer")
	}
	began := time.Now()
	b.waitOpen()
	return time.Since(began)
}

// Every opening of a terminal waits for the engine to settle on a path. The library's own waits,
// 500 ms for an address a STUN server told of and a second for one not signalled yet, are most of
// the time an opening takes; the engine's shorter wait for one not signalled yet ends once the
// browser has sent its last candidate. The best of a few tries is judged, for a busy machine's sake.
func TestADirectPathIsTakenWithoutALongWait(t *testing.T) {
	as := func(address, kind string) func(string) string {
		return func(c string) string {
			f := strings.Fields(c)
			if len(f) < 8 || f[7] != "host" {
				return c
			}
			if address != "" {
				f[4] = address
			}
			f[7] = kind
			if kind == "srflx" {
				f = append(f[:8], append([]string{"raddr", "0.0.0.0", "rport", "0"}, f[8:]...)...)
			}
			return strings.Join(f, " ")
		}
	}
	for _, c := range []struct {
		name   string
		mangle func(string) string
		within time.Duration
	}{
		{"an address a STUN server told of", as("", "srflx"), 450 * time.Millisecond},
		{"one hidden behind an mDNS name", as("0a1b2c3d4e5f60718293a4b5c6d7e8f9.local", "host"), 200 * time.Millisecond},
	} {
		t.Run(c.name, func(t *testing.T) {
			var all []time.Duration
			for range 4 {
				h := newHarness(t, harnessOpts{})
				d := timeToOpen(t, h.newBrowser(browserOpts{res: trmA, mangleCandidate: c.mangle}))
				all = append(all, d)
				if d <= c.within {
					t.Logf("open after %v", d)
					return
				}
			}
			t.Errorf("open after %v, never within %v", all, c.within)
		})
	}
}

// A relayed browser's checks can come before the candidate that says it is relayed. The planted
// order: the candidate is 80 ms late. The control: the engine still holds back from the relay,
// in case a direct path is found, but no longer than a direct path would take: a machine the
// browser cannot reach directly waits this on every opening.
func TestARelayedPathIsTakenOnceADirectOneHadItsChance(t *testing.T) {
	parallel(t)
	url, _ := countingTURN(t, false)
	h := newHarness(t, harnessOpts{})
	b := h.newBrowser(browserOpts{res: trmA, relayOnly: true,
		browserICE: []webrtc.ICEServer{{URLs: []string{url}, Username: "lem", Credential: "lempass"}},
		mangleCandidate: func(c string) string {
			time.Sleep(80 * time.Millisecond)
			return c
		}})
	d := timeToOpen(t, b)
	t.Logf("open after %v", d)
	if early := relayAcceptanceMinWait * 3 / 4; d < early {
		t.Errorf("the relay was taken after %v, before a direct path had %v", d, early)
	}
	if late := 5 * time.Second; d > late {
		t.Errorf("the relay was taken only after %v, more than %v", d, late)
	}
}
