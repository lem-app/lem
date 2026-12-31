// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"cmp"
	"flag"
	"io"
	"net"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/pion/transport/v5"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What a service gives another machine: the bytes a second of one stream and of eight, each way, and how long a
// word takes there and back alone and beside them. Two whole engines and the service are in this process, over
// this machine's own network. A measurement, not a check; the gate does not run it.
//
//	scripts/go-test.sh -v -run '^TestServiceBench$' ./internal/engine/host/ -servicebench direct
var (
	serviceBench   = flag.String("servicebench", "", "measure a service between two machines: direct or relay")
	serviceBenchMB = flag.Int("servicebench.mb", 0, "megabytes each way; 0 for 256 direct and 8 relayed")
)

func TestServiceBench(t *testing.T) {
	size, o := int64(*serviceBenchMB)<<20, harnessOpts{}
	switch *serviceBench {
	case "":
		t.Skip("a measurement: -servicebench direct or relay")
	case "direct":
		size = cmp.Or(size, 256<<20)
	case "relay":
		wall := walled(t)
		o.hooks.dialNet = func(transport.Net) transport.Net { return wall }
		size = cmp.Or(size, 8<<20)
	default:
		t.Fatalf("-servicebench %q", *serviceBench)
	}
	m := newTwoMachines(t, false, o)
	if *serviceBench == "relay" {
		m.ice = []wire.ICEServer{{URLs: []string{startTURN(t)}, Username: "lem", Credential: "lempass"}}
	}
	m.far.serviceIs(svcFar, serves(t, func(c *net.TCPConn) {
		kind := make([]byte, 1)
		_, _ = io.ReadFull(c, kind)
		switch kind[0] {
		case 'd':
			_, _ = io.CopyN(c, endless{}, size)
		case 'u':
			_, _ = io.Copy(io.Discard, c)
			_, _ = c.Write(kind)
		case 'e':
			_, _ = io.Copy(c, c)
		}
	}))
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	began := func(kind string) *dial.Stream {
		st := m.stream()
		if _, err := st.Write([]byte(kind)); err != nil {
			t.Fatal(err)
		}
		return st
	}
	words := began("e")
	word := func() time.Duration {
		start := time.Now()
		_, err := words.Write([]byte("w"))
		if _, rerr := io.ReadFull(words, make([]byte, 1)); err != nil || rerr != nil {
			t.Fatal(err, rerr)
		}
		return time.Since(start)
	}
	median := func(until <-chan struct{}) time.Duration {
		var all []time.Duration
		for {
			all = append(all, word())
			select {
			case <-until:
				slices.Sort(all)
				return all[len(all)/2]
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	second := make(chan struct{})
	time.AfterFunc(time.Second, func() { close(second) })
	word()
	t.Logf("%s, on %s: a word alone %s", *serviceBench, pairTypes(m.far.engine.conn(m.farCID()).pc), median(second))
	for _, streams := range []int{1, 8} {
		for _, kind := range []string{"d", "u"} {
			var all sync.WaitGroup
			start := time.Now()
			for range streams {
				st := began(kind)
				all.Go(func() {
					if kind == "u" {
						if _, err := io.CopyN(st, endless{}, size/int64(streams)); err != nil {
							t.Error(err)
						}
						_ = st.CloseWrite()
					}
					n, err := io.Copy(io.Discard, io.LimitReader(st, size/int64(streams)))
					if err != nil || n == 0 {
						t.Error(n, err)
					}
					_ = st.Close()
				})
			}
			over := make(chan struct{})
			go func() { all.Wait(); close(over) }()
			beside := median(over)
			took := time.Since(start)
			t.Logf("%s, %d streams, %s: %.1f MB/s, a word beside them %s", *serviceBench, streams,
				map[string]string{"d": "from the service", "u": "to the service"}[kind], float64(size)/1e6/took.Seconds(), beside)
		}
	}
}

type endless struct{}

func (endless) Read(p []byte) (int, error) { return len(p), nil }
