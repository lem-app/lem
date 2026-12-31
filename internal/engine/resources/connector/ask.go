// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http/httputil"
	"os"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

var (
	ErrNoEngine = errors.New("connector: no engine takes connections")
	// ErrNotOurs is said of a socket that another user could have put there.
	ErrNotOurs = errors.New("connector: the socket is not this user's engine's")
)

// Refusal is the engine's word that a service is not reached, or no longer when Cut.
type Refusal struct {
	Code     Code
	Machines []string
	Cut      bool
}

func (r *Refusal) Error() string { return "connector: " + string(r.Code) }

func List(ctx context.Context, sock string) ([]Row, error) {
	c, in, err := ask(ctx, sock, request{List: true})
	if err != nil {
		return nil, err
	}
	defer c.Close()
	r, err := hear(in)
	return r.Services, err
}

// Connect has stdin go to the service and the service to stdout, until each has ended. An empty machine
// is whichever one has a service of that name. A nil error means that all of both arrived. From a keyboard
// nothing is on its way once the service has ended, so its end is that of both.
func Connect(ctx context.Context, sock, service, machine string, stdin io.Reader, keyboard bool, stdout io.Writer) error {
	if !resource.ValidTypedName(service) || machine != "" && !resource.ValidTypedName(machine) {
		return &Refusal{Code: Unknown}
	}
	c, in, err := ask(ctx, sock, request{Service: service, Machine: machine})
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := hear(in); err != nil {
		return err
	}
	unread := make(chan error, 1)
	go func() {
		from := &reading{Reader: stdin}
		_, err := io.Copy(c, from)
		switch {
		case from.err != nil:
			// Closed and not ended: the service is not to take what came until then for all there was.
			unread <- from.err
			_ = c.Close()
		case err == nil:
			_ = c.CloseWrite()
		}
	}()
	err = take(in, stdout, keyboard)
	select {
	case err = <-unread:
	default:
	}
	return err
}

func take(in *bufio.Reader, stdout io.Writer, keyboard bool) error {
	from := &reading{Reader: httputil.NewChunkedReader(in)}
	if _, err := io.Copy(stdout, from); err != nil {
		if from.err != nil {
			return &Refusal{Code: Failed, Cut: true}
		}
		return err
	}
	if err := whole(in); err != nil {
		return err
	}
	// Whoever reads this program's output learns that the service has ended while stdin still goes to it.
	if out, ok := stdout.(io.Closer); ok {
		if err := out.Close(); err != nil {
			return err
		}
	}
	if keyboard {
		return nil
	}
	return whole(in)
}

func whole(in *bufio.Reader) error {
	_, err := hear(in)
	if no := (*Refusal)(nil); errors.As(err, &no) {
		no.Cut = true
	}
	return err
}

// reading keeps the error of a read, which io.Copy gives as it does a write's.
type reading struct {
	io.Reader
	err error
}

func (r *reading) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if err != nil && err != io.EOF {
		r.err = err
	}
	return n, err
}

func ask(ctx context.Context, sock string, q request) (*net.UnixConn, *bufio.Reader, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", sock)
	if err != nil {
		return nil, nil, ErrNoEngine
	}
	c := conn.(*net.UnixConn)
	if !peer.Ours("connect socket", c, sock, os.Geteuid(), peer.User) {
		_ = c.Close()
		return nil, nil, ErrNotOurs
	}
	if err := json.NewEncoder(c).Encode(q); err != nil {
		_ = c.Close()
		return nil, nil, &Refusal{Code: Failed}
	}
	return c, bufio.NewReader(c), nil
}

func hear(in *bufio.Reader) (r reply, err error) {
	line, err := in.ReadBytes('\n')
	if err != nil || json.Unmarshal(line, &r) != nil || !r.OK && r.Error == "" {
		return r, &Refusal{Code: Failed}
	}
	if !r.OK {
		return r, &Refusal{Code: r.Error, Machines: r.Machines}
	}
	return r, nil
}
