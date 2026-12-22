// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"net"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/unix"
)

func described(ifs []*transport.Interface) []string {
	var out []string
	for _, i := range ifs {
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			out = append(out, fmt.Sprintf("%d %s %s %s", i.Index, i.Name, i.Flags, a))
		}
	}
	slices.Sort(out)
	return out
}

// Where a listing is not slow, the addresses are those the library itself finds.
func TestListsWhatTheLibraryLists(t *testing.T) {
	std, err := stdnet.NewNet()
	if err != nil {
		t.Fatal(err)
	}
	theirs, _ := std.Interfaces()
	ours, err := listAddresses()
	if err != nil {
		t.Fatal(err)
	}
	if len(ours) == 0 || !slices.Equal(described(ours), described(theirs)) {
		t.Fatalf("ours   %q\ntheirs %q", described(ours), described(theirs))
	}
}

func addressMessage(index uint32, prefix byte, attrs ...[]byte) []byte {
	body := []byte{syscall.AF_INET, prefix, 0, 0, byte(index), byte(index >> 8), 0, 0}
	for _, a := range attrs {
		body = append(body, a...)
	}
	n := syscall.NLMSG_HDRLEN + len(body)
	head := []byte{byte(n), byte(n >> 8), 0, 0, syscall.RTM_NEWADDR, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0}
	return append(head, body...)
}

func addressAttr(typ byte, ip ...byte) []byte { return append([]byte{8, 0, typ, 0}, ip...) }

// One dump, of the addresses, however many interfaces there are, and none of the links.
func TestListingTakesOneDump(t *testing.T) {
	const many = 300
	var b []byte
	for k := range many {
		at := addressAttr(syscall.IFA_ADDRESS, 10, byte(k>>8), byte(k), 1)
		b = append(b, addressMessage(uint32(k+1), 24, at, addressAttr(syscall.IFA_LOCAL, 10, byte(k>>8), byte(k), 1))...)
	}
	// A point-to-point link: the other end's address, then this one's.
	b = append(b, addressMessage(many+1, 32, addressAttr(syscall.IFA_ADDRESS, 10, 9, 9, 9), addressAttr(syscall.IFA_LOCAL, 10, 9, 9, 8))...)
	var dumps []int
	ifs, err := addressesFrom(func(proto, _ int) ([]byte, error) {
		dumps = append(dumps, proto)
		return b, nil
	}, func(index int) (net.Interface, error) {
		if index == 7 {
			return net.Interface{}, unix.ENODEV
		}
		return net.Interface{Index: index, Name: fmt.Sprintf("br-%d", index)}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(dumps, []int{syscall.RTM_GETADDR}) {
		t.Fatalf("dumps %v, want one, of the addresses", dumps)
	}
	if len(ifs) != many {
		t.Fatalf("%d interfaces, want %d: all but the one that has gone", len(ifs), many)
	}
	if addrs, _ := ifs[many-1].Addrs(); len(addrs) != 1 || addrs[0].String() != "10.9.9.8/32" {
		t.Fatalf("the point-to-point address: %v", addrs)
	}
}

// What addressesLate is set against.
func BenchmarkListAddresses(b *testing.B) {
	for _, c := range []struct {
		name string
		list func() ([]*transport.Interface, error)
	}{{"engine", listAddresses}, {"library", func() ([]*transport.Interface, error) {
		n, err := stdnet.NewNet()
		if err != nil {
			return nil, err
		}
		return n.Interfaces()
	}}} {
		b.Run(c.name, func(b *testing.B) {
			var slowest time.Duration
			for b.Loop() {
				begun := time.Now()
				if _, err := c.list(); err != nil {
					b.Fatal(err)
				}
				slowest = max(slowest, time.Since(begun))
			}
			b.ReportMetric(float64(slowest.Microseconds()), "slowest-µs")
		})
	}
}
