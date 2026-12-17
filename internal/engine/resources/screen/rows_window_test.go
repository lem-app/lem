// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
)

// A simulation of the frames' window over a link, in simulated time, with
// the real screen making the frames: how many frames a browser draws and how
// long a key's echo takes, against the byte stream over the same link.

type link struct {
	oneWay float64 // ms
	bw     float64 // bytes a ms; 0 is without bound
	free   float64 // when the link is next free to send
}

// send is when bytes put on the link now arrive.
func (l *link) send(now float64, n int) float64 {
	at := max(now, l.free)
	if l.bw > 0 {
		at += float64(n) / l.bw
	}
	l.free = at
	return at + l.oneWay
}

// queued is the bytes put on the link and not yet sent.
func (l *link) queued(now float64) float64 {
	if l.bw == 0 {
		return 0
	}
	return max(l.free-now, 0) * l.bw
}

type inflight struct {
	seq    uint64
	bytes  int
	sentAt float64
	// When its last byte leaves for the link.
	gone float64
}

type arrival struct {
	at  float64
	seq uint64
}

// windowPolicy is what the pump may send.
type windowPolicy int

const (
	oneInFlight windowPolicy = iota
	window
	// A view: the browser sends nothing, and the engine acks a frame once the connection
	// has sent it and has less than 64 KiB left to send.
	viewAcked
)

type simResult struct {
	drawn     int // frames drawn with something new
	echoes    []float64
	bytes     int
	maxQueued float64 // ms of the oldest frame unacked, at most
	keys      int
	// The most bytes waiting to go on the link.
	maxBytes float64
}

const (
	vsync     = 1000.0 / 60
	simMs     = 3000
	floodRate = 20 << 10 // bytes a ms the program prints during a flood: 20 MiB/s
	keyEvery  = 150.0
)

func keysAt(rng *rand.Rand) []float64 {
	var ks []float64
	for t := 100.0; t < simMs-400; t += keyEvery * (0.5 + rng.Float64()) {
		ks = append(ks, t)
	}
	return ks
}

// simRows runs the row stream with the given policy.
func simRows(t *testing.T, rtt, bw float64, flooding bool, pol windowPolicy) simResult {
	p := NewPool(Limits{})
	defer p.Close()
	s, err := p.New(benchCols, benchRows)
	if err != nil {
		t.Fatal(err)
	}
	rng := rand.New(rand.NewPCG(1, 2))
	out := floodOutput(rng, 64<<20)
	keys := keysAt(rand.New(rand.NewPCG(3, 4)))
	down := &link{oneWay: rtt / 2, bw: bw}
	res := simResult{keys: len(keys)}
	var flight []inflight
	var arrivals []arrival
	var acks []arrival // acks on their way back: at, seq drawn
	var sent, drawnSeq, arrivedSeq uint64
	lastSend := -1e9
	rttMin := 1e9
	ackedBytes := []struct {
		at float64
		n  int
	}{}
	echoSeq := map[int]uint64{} // key index to the first frame with its echo
	var keyArrive []float64
	for _, k := range keys {
		keyArrive = append(keyArrive, k+rtt/2)
	}
	nextKey := 0
	echoPending := false
	fed := 0
	nextVsync := vsync
	for now := 0.0; now < simMs; now += 0.25 {
		if flooding && int(now*4)%4 == 0 {
			n := floodRate
			if fed+n > len(out) {
				fed = 0
			}
			s.Write(out[fed : fed+n])
			fed += n
		}
		for nextKey < len(keys) && keyArrive[nextKey] <= now {
			s.Write([]byte("x"))
			_, seq, _ := s.frame(s.Epoch(), sent, true, false, false)
			echoSeq[nextKey] = seq
			if seq == sent {
				echoSeq[nextKey] = seq + 1
			}
			echoPending = true
			nextKey++
		}
		// Acks back.
		for len(acks) > 0 && acks[0].at <= now {
			a := acks[0]
			acks = acks[1:]
			for len(flight) > 0 && flight[0].seq <= a.seq {
				f := flight[0]
				flight = flight[1:]
				rttMin = min(rttMin, now-f.sentAt)
				ackedBytes = append(ackedBytes, struct {
					at float64
					n  int
				}{now, f.bytes})
			}
		}
		// A view's acks: the engine's, as the link takes the frames.
		if pol == viewAcked {
			for len(flight) > 0 && flight[0].gone <= now && down.queued(now) <= 64<<10 {
				f := flight[0]
				flight = flight[1:]
				rttMin = min(rttMin, now-f.sentAt+rtt)
				ackedBytes = append(ackedBytes, struct {
					at float64
					n  int
				}{now, f.bytes})
			}
		}
		res.maxBytes = max(res.maxBytes, down.queued(now))
		// The pump.
		f, seq, _ := s.frame(s.Epoch(), sent, true, false, false)
		if f != nil {
			ok := false
			switch pol {
			case oneInFlight:
				ok = len(flight) == 0
			case window, viewAcked:
				inBytes := 0
				for _, x := range flight {
					inBytes += x.bytes
				}
				// What the link took in the last round trip and a quarter
				// more, and never less than 16 KiB; and nothing older in
				// flight than the shortest round trip seen and 50 ms.
				rate := 0
				for _, a := range ackedBytes {
					if a.at >= now-rttMin-vsync {
						rate += a.n
					}
				}
				limit := max(16<<10, rate*5/4)
				old := len(flight) > 0 && now-flight[0].sentAt > rttMin+vsync+50
				paced := now-lastSend >= vsync-0.01
				ok = (echoPending && pol == window) || (paced && inBytes+len(f) <= limit && !old)
			}
			if ok {
				at := down.send(now, len(f)+8)
				flight = append(flight, inflight{seq, len(f), now, at - down.oneWay})
				arrivals = append(arrivals, arrival{at, seq})
				sent, lastSend, echoPending = seq, now, false
				res.bytes += len(f)
			}
		}
		if len(flight) > 0 {
			res.maxQueued = max(res.maxQueued, now-flight[0].sentAt)
		}
		for len(arrivals) > 0 && arrivals[0].at <= now {
			arrivedSeq = arrivals[0].seq
			arrivals = arrivals[1:]
		}
		if now >= nextVsync {
			if arrivedSeq > drawnSeq {
				drawnSeq = arrivedSeq
				res.drawn++
				if pol != viewAcked {
					acks = append(acks, arrival{now + rtt/2, drawnSeq})
				}
				for k, es := range echoSeq {
					if es <= drawnSeq {
						res.echoes = append(res.echoes, now-keys[k])
						delete(echoSeq, k)
					}
				}
			}
			nextVsync += vsync
		}
	}
	return res
}

// simBytes runs the byte stream: output goes on the link as it is printed,
// and the program waits while more than 1 MiB is unsent.
func simBytes(rtt, bw float64, flooding bool) simResult {
	keys := keysAt(rand.New(rand.NewPCG(3, 4)))
	down := &link{oneWay: rtt / 2, bw: bw}
	res := simResult{keys: len(keys)}
	type chunk struct {
		at  float64
		key int
	}
	var arrivals []chunk
	nextKey := 0
	nextVsync := vsync
	arrived := false
	var echoesIn []int
	for now := 0.0; now < simMs; now += 0.25 {
		if flooding && int(now*4)%4 == 0 && down.queued(now) < 1<<20 {
			at := down.send(now, floodRate)
			arrivals = append(arrivals, chunk{at, -1})
			res.bytes += floodRate
		}
		for nextKey < len(keys) && keys[nextKey]+rtt/2 <= now {
			at := down.send(now, 1)
			arrivals = append(arrivals, chunk{at, nextKey})
			res.bytes++
			nextKey++
		}
		for len(arrivals) > 0 && arrivals[0].at <= now {
			if k := arrivals[0].key; k >= 0 {
				echoesIn = append(echoesIn, k)
			}
			arrived = true
			arrivals = arrivals[1:]
		}
		res.maxQueued = max(res.maxQueued, down.queued(now)/max(bw, 1e-9))
		res.maxBytes = max(res.maxBytes, down.queued(now))
		if now >= nextVsync {
			if arrived {
				res.drawn++
				arrived = false
				for _, k := range echoesIn {
					res.echoes = append(res.echoes, now-keys[k])
				}
				echoesIn = echoesIn[:0]
			}
			nextVsync += vsync
		}
	}
	return res
}

func pct(xs []float64, q float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	xs = slices.Clone(xs)
	slices.Sort(xs)
	return xs[min(int(q*float64(len(xs))), len(xs)-1)]
}

func TestRowsWindow(t *testing.T) {
	if !*rowsBench {
		t.Skip("measures; -args -rows.bench runs it")
	}
	var b strings.Builder
	b.WriteString("\n| link | load | stream | frames drawn/s | echo p50 ms | echo p95 ms | KB/s down | oldest unacked ms | most queued KB |\n|---|---|---|---|---|---|---|---|---|\n")
	links := []struct {
		name string
		rtt  float64
		bw   float64
	}{
		{"0 ms", 0, 0}, {"40 ms", 40, 0}, {"100 ms", 100, 0},
		{"100 ms, 250 KB/s", 100, 250},
	}
	for _, l := range links {
		for _, flooding := range []bool{false, true} {
			load := "at rest"
			if flooding {
				load = "flood 20 MiB/s"
			}
			row := func(name string, r simResult) {
				echo := func(q float64) string {
					// A key whose echo never came counts as the longest.
					all := slices.Clone(r.echoes)
					for len(all) < r.keys {
						all = append(all, 1e9)
					}
					if v := pct(all, q); v < 1e9 {
						return fmt.Sprintf("%.0f", v)
					}
					return "never"
				}
				fmt.Fprintf(&b, "| %s | %s | %s | %.0f | %s | %s | %.0f | %.0f | %.0f |\n", l.name, load, name,
					float64(r.drawn)/(simMs/1000), echo(0.5), echo(0.95), float64(r.bytes)/simMs, r.maxQueued, r.maxBytes/1024)
			}
			row("rows, window", simRows(t, l.rtt, l.bw, flooding, window))
			row("rows, one in flight", simRows(t, l.rtt, l.bw, flooding, oneInFlight))
			row("rows, a view", simRows(t, l.rtt, l.bw, flooding, viewAcked))
			row("bytes", simBytes(l.rtt, l.bw, flooding))
		}
	}
	t.Log(b.String())
}
