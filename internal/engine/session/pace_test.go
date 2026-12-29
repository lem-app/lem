// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package session

import (
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lem-app/lem/internal/engine/protocol"
)

// The most a relayed session sends in one second, with what the packets add, passes the policer
// of the relay it is served with; the same bytes on a direct connection wait for nothing.
func TestRelayedStreamsStayUnderTheRelaysRate(t *testing.T) {
	conf, err := os.ReadFile("../../../deploy/coturn/turnserver.conf")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^max-bps=(\d+)$`).FindSubmatch(conf)
	if m == nil {
		t.Fatal("turnserver.conf has no max-bps")
	}
	maxBPS, _ := strconv.Atoi(string(m[1]))

	type sentFrame struct {
		at    time.Time
		bytes int
	}
	send := func(t *testing.T, relayed bool) []sentFrame {
		var sent []sentFrame
		s := New(nil, false)
		defer s.Close()
		s.Relayed = func() bool { return relayed }
		s.sendFrame = func(_ uint32, _ uint16, p []byte) error {
			sent = append(sent, sentFrame{time.Now(), len(p)})
			return nil
		}
		s.streams[1] = newStreamState(1, nil, false)
		for range 100 {
			if err := s.sendStreamFrame(1, protocol.FlagDAT, make([]byte, protocol.MaxChunkSize)); err != nil {
				t.Fatal(err)
			}
		}
		return sent
	}

	synctest.Test(t, func(t *testing.T) {
		sent := send(t, true)
		for i, first := range sent {
			bytes := 0
			for _, f := range sent[i:] {
				if f.at.Sub(first.at) < time.Second {
					bytes += f.bytes
				}
			}
			if wire := bytes * 110 / 100; wire > maxBPS {
				t.Fatalf("%d bytes in one second, %d on the wire: the relay drops what passes %d", bytes, wire, maxBPS)
			}
		}
	})
	synctest.Test(t, func(t *testing.T) {
		sent := send(t, false)
		if took := sent[len(sent)-1].at.Sub(sent[0].at); took != 0 {
			t.Fatalf("a direct connection's frames waited %v", took)
		}
	})
}

func TestStreamEndedWhileItWaitsForTheRelaySendsNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(nil, false)
		defer s.Close()
		s.Relayed = func() bool { return true }
		s.sendFrame = func(uint32, uint16, []byte) error {
			t.Error("sent a frame of an ended stream")
			return nil
		}
		st := newStreamState(1, nil, false)
		s.streams[1] = st
		s.relayPace.ReserveN(time.Now(), RelayBurst)
		ended := make(chan error)
		go func() { ended <- s.sendStreamFrame(1, protocol.FlagDAT, make([]byte, protocol.MaxChunkSize)) }()
		synctest.Wait()
		st.stopNow()
		if err := <-ended; err != errStreamClosed {
			t.Fatalf("got %v, want %v", err, errStreamClosed)
		}
	})
}

func TestBrowserSendsAtTheSameRelayRate(t *testing.T) {
	b, err := os.ReadFile("../../control/web/connection.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{
		fmt.Sprintf("export const RELAY_RATE = %d;", RelayRate),
		fmt.Sprintf("export const RELAY_BURST = %d * 1024;", RelayBurst>>10),
	} {
		if !strings.Contains(string(b), line) {
			t.Errorf("connection.js no longer has: %s", line)
		}
	}
}
