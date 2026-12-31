// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestTheEnginesLogHasNoWordsOfAServiceInIt(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	// The client closes the connection only after it has logged.
	closed := make(chan struct{})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Read(make([]byte, 4096))
			_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokplanted")
			_, _ = io.Copy(io.Discard, c)
			_ = c.Close()
			closed <- struct{}{}
		}
	}()
	var kept bytes.Buffer
	was := log.Writer()
	defer log.SetOutput(was)
	log.SetOutput(&kept)
	asks := func() {
		t.Helper()
		r, err := (&http.Client{Transport: &http.Transport{}}).Get("http://" + ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		_ = r.Body.Close()
		select {
		case <-closed:
		case <-time.After(20 * time.Second):
			t.Fatal("the connection stays")
		}
	}
	asks()
	_ = log.Writer() // takes the log's lock, after which what it has written can be read
	if !strings.Contains(kept.String(), "planted") {
		t.Fatalf("net/http no longer logs it: %q", kept.String())
	}
	kept.Reset()

	t.Setenv("XDG_STATE_HOME", t.TempDir())
	if code := runEngine(io.Discard); code != 1 {
		t.Fatalf("not enrolled, and it ends with %d", code)
	}
	asks()
	log.Print("resources: a line of our own")
	if got := kept.String(); strings.Contains(got, "planted") || !strings.Contains(got, "a line of our own") {
		t.Errorf("logged: %q", got)
	}
}
