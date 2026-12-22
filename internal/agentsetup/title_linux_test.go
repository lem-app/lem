// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"bytes"
	"path/filepath"
	"reflect"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Planted: what Claude Code has beside the file, a secret of the same process and another
// process's file. By the kernel's word only the one file is opened, and the folder never listed.
func TestSessionTitleOpensOneFile(t *testing.T) {
	b := newBox(t)
	file := b.claudeSession(titled)
	dir := filepath.Dir(file)
	for _, name := range []string{"31.966802c3.key", "31.json.tmp", "32.json", "310.json"} {
		b.write(filepath.Join(dir, name), titled)
	}
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if _, err := unix.InotifyAddWatch(fd, dir, unix.IN_OPEN); err != nil {
		t.Fatal(err)
	}
	if title, _ := b.SessionTitle(31, "s1"); title != "Fix the login" {
		t.Fatalf("%q", title)
	}
	_, _ = b.SessionTitle(33, "s1")
	buf := make([]byte, 16<<10)
	n, err := unix.Read(fd, buf)
	if err != nil {
		t.Fatal(err)
	}
	var opened []string
	for at := 0; at < n; {
		e := (*unix.InotifyEvent)(unsafe.Pointer(&buf[at]))
		at += unix.SizeofInotifyEvent
		opened = append(opened, string(bytes.TrimRight(buf[at:at+int(e.Len)], "\x00"))) // "" for the folder itself
		at += int(e.Len)
	}
	if !reflect.DeepEqual(opened, []string{"31.json"}) {
		t.Fatalf("opened %q", opened)
	}
}
