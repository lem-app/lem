// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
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

// The type of the browser's candidate on the engine's selected pair.
func remoteKind(t *testing.T, h *harness, b *browser) string {
	t.Helper()
	h.mu.Lock()
	hc := h.engine.conn(b.cid)
	h.mu.Unlock()
	if hc == nil {
		return "unknown (no connection)"
	}
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil {
		return fmt.Sprintf("unknown (%v)", err)
	}
	return pair.Remote.Typ.String()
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
			// Each try says which candidate the browser's side of the path was: "host" for an
			// address the engine named from its checks, "prflx" for one the library's wait let through.
			var all []string
			for range 4 {
				h := newHarness(t, harnessOpts{})
				b := h.newBrowser(browserOpts{res: trmA, mangleCandidate: c.mangle})
				d := timeToOpen(t, b)
				all = append(all, fmt.Sprintf("%v as %s", d, remoteKind(t, h, b)))
				if d <= c.within {
					t.Logf("open after %s", all[len(all)-1])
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
	if late := 6 * time.Second; d > late {
		t.Errorf("the relay was taken only after %v, more than %v", d, late)
	}
}

// The library takes in a signalled candidate only some time after it is added, so its list can
// still show a relay's address as peer-reflexive once the browser's last candidate is in. The
// planted case: a relay's address, still peer-reflexive, that the browser signalled. The control:
// only an address the browser never signalled is named.
func TestOnlyAnAddressTheBrowserNeverSignalledIsNamed(t *testing.T) {
	signalled := map[string]bool{}
	for _, c := range []string{
		"candidate:1 1 udp 16777215 203.0.113.9 3478 typ relay raddr 0.0.0.0 rport 0",
		"candidate:2 1 udp 2113937151 0a1b2c3d4e5f60718293a4b5c6d7e8f9.local 50000 typ host",
		"candidate:3 1 udp 1677729535 2001:DB8::0:1 50001 typ srflx raddr 0.0.0.0 rport 0",
	} {
		signalled[candidateAddress(c)] = true
	}
	remote := func(id, ip string, port int32, typ webrtc.ICECandidateType, proto string) webrtc.ICECandidateStats {
		return webrtc.ICECandidateStats{ID: id, Type: webrtc.StatsTypeRemoteCandidate, IP: ip, Port: port, CandidateType: typ, Protocol: proto}
	}
	stats := webrtc.StatsReport{
		"relay": remote("relay", "203.0.113.9", 3478, webrtc.ICECandidateTypePrflx, "udp"),
		"srflx": remote("srflx", "2001:db8::1", 50001, webrtc.ICECandidateTypePrflx, "udp"),
		"lan":   remote("lan", "192.168.1.20", 50000, webrtc.ICECandidateTypePrflx, "udp"),
		"tcp":   remote("tcp", "192.168.1.21", 50000, webrtc.ICECandidateTypePrflx, "tcp"),
		"host":  remote("host", "192.168.1.22", 50000, webrtc.ICECandidateTypeHost, "udp"),
		"local": webrtc.ICECandidateStats{ID: "local", Type: webrtc.StatsTypeLocalCandidate, IP: "192.168.1.23", Port: 1, CandidateType: webrtc.ICECandidateTypePrflx, Protocol: "udp"},
	}
	var named []string
	for _, c := range unsignalledReflexive(stats, signalled) {
		named = append(named, c.ID)
	}
	if len(named) != 1 || named[0] != "lan" {
		t.Errorf("named %v, want only [lan]", named)
	}
}
