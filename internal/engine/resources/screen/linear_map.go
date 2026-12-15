// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build linux || darwin

package screen

import "syscall"

// An instance's memory is a mapping of its own.
const mapped = true

// reserve maps n bytes that are private to the process, backed by no file
// and open to no access. Such a mapping takes address space alone: no memory
// and, where the system keeps strict accounts of what it has promised
// (Linux with overcommit off), none of the promise either, which is charged
// for writable private memory only. Hundreds of instances' reservations
// together are then no more to the system than what the instances use.
func reserve(n uint64) ([]byte, error) {
	return syscall.Mmap(-1, 0, int(n), syscall.PROT_NONE, syscall.MAP_PRIVATE|syscall.MAP_ANON)
}

// commit opens the reservation's bytes from 'from' to 'to' for reading and
// writing. They are the system's zero pages until written to. A system that
// keeps strict accounts charges them here and refuses when it has no more
// to promise; the instance is then told it has no more memory. Any other
// charges a page when it is first written, and has no way to refuse then:
// under a limit set on the process from outside (a control group's) it is
// the process that ends, as it would for any memory of its own.
func commit(buf []byte, from, to uint64) error {
	return syscall.Mprotect(buf[from:to], syscall.PROT_READ|syscall.PROT_WRITE)
}

// unreserve gives the whole mapping back.
func unreserve(buf []byte) error { return syscall.Munmap(buf) }
