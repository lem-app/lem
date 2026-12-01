// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package relaymeter

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"time"
)

// CLI ends coturn sessions over coturn's telnet CLI (cli, cli-password;
// 127.0.0.1:5766 by default, in coturn's network namespace, which only the
// meter shares). coturn 4.19.2 (turn_admin_server.c) greets, asks
// "Enter password: ", and after each command prints the cursor "> ". It
// runs whatever one read delivers as one command, so each line is sent
// only after the previous answer. "cs <session>" ends a session
// ("Forceful shutdown"); its final usage is logged before "closed".
type CLI struct {
	Addr     string
	Password string
	Timeout  time.Duration // per exchange; 0 = 5 s
}

// Check logs in and out, ending nothing: the CLI answers, and takes the
// password.
func (c *CLI) Check() error { return c.run(nil) }

// Cancel ends each session, in one login.
func (c *CLI) Cancel(sessions []string) error {
	if len(sessions) == 0 {
		return nil
	}
	return c.run(sessions)
}

func (c *CLI) run(sessions []string) error {
	to := c.Timeout
	if to == 0 {
		to = 5 * time.Second
	}
	conn, err := net.DialTimeout("tcp", c.Addr, to)
	if err != nil {
		return err
	}
	defer conn.Close()
	r := &prompter{c: conn, to: to}
	if err := r.until("Enter password: "); err != nil {
		return fmt.Errorf("coturn cli: no password prompt: %w", err)
	}
	if err := r.send(c.Password); err != nil {
		return err
	}
	if err := r.until("> "); err != nil {
		return fmt.Errorf("coturn cli: login refused: %w", err)
	}
	for _, s := range sessions {
		if err := r.send("cs " + s); err != nil {
			return err
		}
		if err := r.until("> "); err != nil {
			return fmt.Errorf("coturn cli: cs %s: %w", s, err)
		}
	}
	_ = r.send("quit")
	return nil
}

// prompter reads coturn's telnet output, dropping telnet commands.
type prompter struct {
	c   net.Conn
	to  time.Duration
	buf []byte
}

func (p *prompter) send(line string) error {
	_ = p.c.SetWriteDeadline(time.Now().Add(p.to))
	_, err := p.c.Write([]byte(line + "\r\n"))
	return err
}

// until reads until the text read so far ends with want (ignoring
// trailing blanks other than want's own), then forgets it.
func (p *prompter) until(want string) error {
	_ = p.c.SetReadDeadline(time.Now().Add(p.to))
	chunk := make([]byte, 4096)
	for {
		if i := bytes.LastIndex(p.buf, []byte(want)); i >= 0 && len(bytes.TrimRight(p.buf[i+len(want):], "\r\n")) == 0 {
			p.buf = p.buf[:0]
			return nil
		}
		if len(p.buf) > 1<<20 {
			return errors.New("too much output")
		}
		n, err := p.c.Read(chunk)
		p.buf = append(p.buf, stripTelnet(chunk[:n])...)
		if err != nil {
			return err
		}
	}
}

// stripTelnet drops IAC sequences (RFC 854): IAC IAC is a literal 0xff,
// IAC SB … IAC SE a subnegotiation, IAC <verb> <option> a negotiation.
func stripTelnet(b []byte) []byte {
	const iac, sb, se = 0xff, 0xfa, 0xf0
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); i++ {
		if b[i] != iac {
			out = append(out, b[i])
			continue
		}
		if i+1 >= len(b) {
			break
		}
		switch v := b[i+1]; {
		case v == iac:
			out = append(out, iac)
			i++
		case v == sb:
			j := bytes.Index(b[i+2:], []byte{iac, se})
			if j < 0 {
				return out
			}
			i += 2 + j + 1
		case v >= 0xfb && v <= 0xfe: // WILL, WONT, DO, DONT <option>
			i += 2
		default:
			i++
		}
	}
	return out
}
