// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/binary"
	"errors"
	"net"
	"syscall"

	"github.com/pion/transport/v5"
	"golang.org/x/sys/unix"
)

// listAddresses asks the kernel once for every address, then for the name and flags of each
// interface that has one. The standard library asks for the list of all links as well, and for
// every address again per interface. The list of links is the one to avoid: it is some twenty
// times the size, and the kernel makes each page of it under the lock that every change to a
// network also takes, so where containers start and stop it can take many seconds.
func listAddresses() ([]*transport.Interface, error) {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = unix.Close(fd) }()
	return addressesFrom(syscall.NetlinkRIB, func(index int) (net.Interface, error) { return linkOf(fd, index) })
}

func addressesFrom(dump func(proto, family int) ([]byte, error), link func(index int) (net.Interface, error)) ([]*transport.Interface, error) {
	b, err := dump(syscall.RTM_GETADDR, syscall.AF_UNSPEC)
	if err != nil {
		return nil, err
	}
	msgs, err := syscall.ParseNetlinkMessage(b)
	if err != nil {
		return nil, err
	}
	var ifs []*transport.Interface
	byIndex := map[int]*transport.Interface{}
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < syscall.SizeofIfAddrmsg {
			continue
		}
		index := int(binary.NativeEndian.Uint32(m.Data[4:8]))
		attrs, err := syscall.ParseNetlinkRouteAttr(&m)
		if err != nil {
			return nil, err
		}
		addr := addressOf(int(m.Data[1]), attrs)
		if addr == nil {
			continue
		}
		i, seen := byIndex[index]
		if !seen {
			l, err := link(index)
			switch {
			case err == nil:
				i = transport.NewInterface(l)
				ifs = append(ifs, i)
			case !errors.Is(err, unix.ENODEV) && !errors.Is(err, unix.ENXIO):
				return nil, err
			}
			// Nil for one that has gone since the addresses were read.
			byIndex[index] = i
		}
		if i != nil {
			i.AddAddress(addr)
		}
	}
	return ifs, nil
}

// On a point-to-point link the address is the other end's, and the local one is this machine's.
func addressOf(prefix int, attrs []syscall.NetlinkRouteAttr) *net.IPNet {
	var ip net.IP
	for _, a := range attrs {
		if a.Attr.Type == syscall.IFA_LOCAL || (a.Attr.Type == syscall.IFA_ADDRESS && ip == nil) {
			ip = net.IP(a.Value)
		}
	}
	if len(ip) != net.IPv4len && len(ip) != net.IPv6len {
		return nil
	}
	return &net.IPNet{IP: ip.To16(), Mask: net.CIDRMask(prefix, 8*len(ip))}
}

func linkOf(fd, index int) (net.Interface, error) {
	r, err := unix.NewIfreq("")
	if err != nil {
		return net.Interface{}, err
	}
	r.SetUint32(uint32(index))
	if err := unix.IoctlIfreq(fd, unix.SIOCGIFNAME, r); err != nil {
		return net.Interface{}, err
	}
	name := r.Name()
	if err := unix.IoctlIfreq(fd, unix.SIOCGIFFLAGS, r); err != nil {
		return net.Interface{}, err
	}
	l := net.Interface{Index: index, Name: name}
	for _, f := range []struct {
		raw uint16
		is  net.Flags
	}{
		{unix.IFF_UP, net.FlagUp}, {unix.IFF_RUNNING, net.FlagRunning}, {unix.IFF_BROADCAST, net.FlagBroadcast},
		{unix.IFF_LOOPBACK, net.FlagLoopback}, {unix.IFF_POINTOPOINT, net.FlagPointToPoint}, {unix.IFF_MULTICAST, net.FlagMulticast},
	} {
		if r.Uint16()&f.raw != 0 {
			l.Flags |= f.is
		}
	}
	return l, nil
}
