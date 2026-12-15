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
// writing. They are the system's zero pages until written to, and are
// charged to the process from here on; a system with no more to promise
// refuses, and the instance is then told it has no more memory.
func commit(buf []byte, from, to uint64) error {
	return syscall.Mprotect(buf[from:to], syscall.PROT_READ|syscall.PROT_WRITE)
}

// unreserve gives the whole mapping back. A failure leaves it mapped, which
// costs memory and breaks nothing; there is no one to tell.
func unreserve(buf []byte) { _ = syscall.Munmap(buf) }
