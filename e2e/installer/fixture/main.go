// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Command lem-installer-fixture is the installer harness's helper; it exists
// only in docker/installer-test.Dockerfile's image:
//
//	enroll    write a valid enrollment naming an unreachable control plane,
//	          so `lem install` starts an engine that retries forever
//	serve     HTTPS file server for install.sh (the container has no route
//	          out) and an enrollment control plane with a browser behind it,
//	          which answers a machine once it holds the line or the link
//	line      make a line's token as the dashboard does, print it, and hand
//	          its secret to that browser
//	forms     TOKEN-OR-LINK: print the forms its secret could leak in, one a
//	          line, for the harness to look for in the control plane's log
//	gen-cert  a test CA and a certificate for 127.0.0.1
//	holder-start  start the terminal holder as the engine does: this binary as
//	          the holder, under the user's service manager
//	pty-holder    that holder; it has no emulator and creates no terminal
//	holder-term   create: make a terminal in the user's holder and print its
//	          id; status ID: print running, exited or gone; type ID TEXT:
//	          type TEXT into it, as a person at that terminal would
//	holder-probe  SOCKET answered|refused: connect as whoever runs it and say
//	          whether the holder answered a hello
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: lem-installer-fixture enroll | serve ... | gen-cert ...")
		os.Exit(2)
	}
	if _, err := os.Stat("/etc/lem-installer-test"); err != nil {
		fmt.Fprintln(os.Stderr, "lem-installer-fixture: only inside the installer test image (/etc/lem-installer-test)")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "enroll":
		err = enroll()
	case "serve":
		err = serve(os.Args[2:])
	case "gen-cert":
		err = genCert(os.Args[2:])
	case "line":
		err = newLine()
	case "forms":
		err = forms(os.Args[2:])
	case "holder-start":
		err = holderStart()
	case "pty-holder":
		os.Exit(ptyholder.Main(os.Args[2:], os.Stderr, nil))
	case "holder-probe":
		err = holderProbe(os.Args[2:])
	case "holder-term":
		err = holderTerm(os.Args[2:])
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "lem-installer-fixture %s: %v\n", os.Args[1], err)
		os.Exit(1)
	}
}

func holderSocket() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if s := ptyholder.DefaultSocket(home); s != "" {
		return s, nil
	}
	return "", fmt.Errorf("no place for the holder's socket")
}

func holderStart() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	sock, err := holderSocket()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	s := &ptyholder.Starter{Self: self, Args: []string{"pty-holder"}, Socket: sock}
	if err := s.Ensure(ctx); err != nil {
		return err
	}
	info, err := (&ptyholder.Client{Socket: sock}).Hello(ctx)
	if err != nil {
		return err
	}
	fmt.Printf("holder %d on %s\n", info.PID, sock)
	return nil
}

// Through the engine's client, checks and all: what the engine's terminals will go through.
func holderTerm(args []string) error {
	sock, err := holderSocket()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c := &ptyholder.Client{Socket: sock}
	switch {
	case len(args) == 1 && args[0] == "create":
		id := resource.NewID(resource.PrefixTerminal, time.Now())
		if _, _, err := c.Create(ctx, id, "", 80, 24); err != nil {
			return err
		}
		fmt.Println(id)
		return nil
	case len(args) == 2 && args[0] == "status":
		_, t, err := c.Status(ctx, args[1])
		switch {
		case ptyholder.CodeOf(err) == ptyholder.CodeNotFound:
			fmt.Println("gone")
		case err != nil:
			return err
		case t.Running:
			fmt.Println("running")
		default:
			fmt.Println("exited")
		}
		return nil
	case len(args) == 3 && args[0] == "type":
		t, err := c.Type(ctx, args[1])
		if err != nil {
			return err
		}
		defer t.Close()
		if err := t.Input([]byte(args[2])); err != nil {
			return err
		}
		// Taken, not only sent: the holder's word comes in through Next.
		if err := t.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
			return err
		}
		for t.Pending() > 0 {
			if _, err := t.Next(); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("usage: holder-term create | status ID | type ID TEXT")
}

// Without the client's own checks, which would stop another user before the holder could:
// the frame is written as the protocol has it, a type byte, a length and the hello.
func holderProbe(args []string) error {
	if len(args) != 2 || (args[1] != "answered" && args[1] != "refused") {
		return fmt.Errorf("usage: holder-probe SOCKET answered|refused")
	}
	c, err := net.DialTimeout("unix", args[0], 5*time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	hello := fmt.Sprintf(`{"v":%d,"role":"control"}`, ptyholder.Version)
	// A holder that refuses closes at once: the write may find the connection gone already.
	_, _ = c.Write(append([]byte{1, 0, 0, 0, byte(len(hello))}, hello...))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	got := "refused"
	if n, _ := io.ReadFull(c, make([]byte, 5)); n == 5 {
		got = "answered"
	}
	if got != args[1] {
		return fmt.Errorf("the holder %s uid %d", got, os.Getuid())
	}
	return nil
}

const cpOrigin = "https://cp.lem-installer-test.invalid"

func enroll() error {
	path, err := devstate.DefaultPath()
	if err != nil {
		return err
	}
	dir, err := devstate.Open(path)
	if err != nil {
		return err
	}
	key, err := devstate.GenerateKey()
	if err != nil {
		return err
	}
	if err := dir.SaveKey(key); err != nil {
		return err
	}
	anchor, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		return err
	}
	return dir.SaveEnrollment(&devstate.Enrollment{
		CPOrigin:        cpOrigin,
		MachineID:       "m-installer-test",
		KeyVersion:      1,
		Owner:           devstate.Owner{Iss: cpOrigin, Sub: "u-installer-test", Ten: "t-installer-test"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
		ContinuityToken: protocol.EncodeBase64URL(token),
	})
}

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	root := fs.String("root", "", "the directory to serve")
	addr := fs.String("addr", "127.0.0.1:8443", "the address")
	cert := fs.String("cert", "", "certificate")
	key := fs.String("key", "", "key")
	logPath := fs.String("log", "", "the request log")
	plain := fs.String("http", "", "also serve the same files over plain HTTP here (the target of /redirect-http/)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	lf, err := os.OpenFile(*logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	l := log.New(lf, "", log.LstdFlags)
	files := http.FileServer(http.Dir(*root))
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme := "https"
		if r.TLS == nil {
			scheme = "http"
		}
		l.Printf("%s %s %s", r.Method, scheme, r.URL.Path)
		switch {
		case strings.HasPrefix(r.URL.Path, "/endless/"):
			// Never ends and has no Content-Length: a download must be bounded while
			// it runs. Stops at 256 MiB and logs how much the client took.
			w.Header().Set("Content-Type", "application/octet-stream")
			buf := make([]byte, 64<<10)
			served := 0
			defer func() { l.Printf("endless %s served %d bytes", r.URL.Path, served) }()
			for served < 256<<20 {
				n, err := w.Write(buf)
				served += n
				if err != nil {
					return
				}
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
			}
		case r.Method == http.MethodPost && (strings.HasPrefix(r.URL.Path, "/v1/enrollments") || strings.HasPrefix(r.URL.Path, "/v1/machines/")):
			enrollCP(w, r, l)
		case strings.HasPrefix(r.URL.Path, "/v1/"):
			// An enrolled engine gets "unavailable" and retries, as while the control
			// plane is down.
			w.WriteHeader(http.StatusServiceUnavailable)
		case strings.HasPrefix(r.URL.Path, "/redirect-http/") && *plain != "":
			http.Redirect(w, r, "http://"+*plain+strings.TrimPrefix(r.URL.Path, "/redirect-http"), http.StatusFound)
		default:
			files.ServeHTTP(w, r)
		}
	})
	if *plain != "" {
		go func() {
			psrv := &http.Server{Addr: *plain, Handler: h, ReadHeaderTimeout: 10 * time.Second}
			l.Printf("plain http: %v", psrv.ListenAndServe())
		}()
	}
	srv := &http.Server{Addr: *addr, Handler: h, ReadHeaderTimeout: 10 * time.Second}
	return srv.ListenAndServeTLS(*cert, *key)
}

// The certificate names localhost.
const harnessCP = "https://localhost:8443"

// What the browser holds: a line's token, or the link the terminal showed. The harness writes it.
const browserFile = "/var/tmp/lemt-browser"

// The secret of a token or a link, and its keys.
func secretOf(v string) (rid, s [16]byte, k protocol.LinkSecret, err error) {
	v = strings.TrimSpace(v)
	raw := ""
	shown := false
	if i := strings.Index(v, "#k="); i >= 0 {
		raw, shown = v[i+3:], true
	} else {
		raw = strings.TrimPrefix(v, "lem1_")
	}
	b, err := protocol.DecodeBase64URL(raw)
	if err != nil || len(b) != 32 {
		return rid, s, k, fmt.Errorf("not a token or a link: %q", v)
	}
	rid, s = [16]byte(b[:16]), [16]byte(b[16:])
	if shown {
		k, err = protocol.NewShownLinkSecret(rid, s)
	} else {
		k, err = protocol.NewLinkSecret(rid, s)
	}
	return rid, s, k, err
}

func newLine() error {
	var rid, s [16]byte
	if _, err := rand.Read(rid[:]); err != nil {
		return err
	}
	if _, err := rand.Read(s[:]); err != nil {
		return err
	}
	tok := protocol.LinkToken(rid, s)
	if err := os.WriteFile(browserFile, []byte(tok+"\n"), 0o600); err != nil {
		return err
	}
	fmt.Println(tok)
	return nil
}

func forms(args []string) error {
	if len(args) != 1 {
		return fmt.Errorf("forms TOKEN-OR-LINK")
	}
	rid, s, _, err := secretOf(args[0])
	if err != nil {
		return err
	}
	// Each encoding of the secret and of the whole token's bytes; base64 without its padding, so
	// that a copy with the padding escaped or dropped is found too.
	for _, b := range [][]byte{s[:], append(rid[:], s[:]...)} {
		fmt.Println(protocol.EncodeBase64URL(b))
		fmt.Println(strings.TrimRight(base64.StdEncoding.EncodeToString(b), "="))
		fmt.Println(hex.EncodeToString(b))
	}
	return nil
}

// One machine at a time, as the harness runs them.
var (
	mu       sync.Mutex
	started  *wire.EnrollmentStartRequest
	usedRIDs = map[string]bool{}
)

func enrollCP(w http.ResponseWriter, r *http.Request, l *log.Logger) {
	reply := func(code int, v any) {
		b, err := wire.Encode(wire.ChanHTTP, v)
		if err != nil {
			l.Printf("enroll encode: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = w.Write(b)
	}
	problem := func(code string) {
		p, _ := wire.NewProblem(code)
		reply(p.Status, p)
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	// Everything the control plane is sent, for the harness to search for the secret.
	l.Printf("enroll request %s %s referer=%q %s", r.Method, r.URL.RequestURI(), r.Referer(), body)
	mu.Lock()
	defer mu.Unlock()
	switch r.URL.Path {
	case "/v1/enrollments":
		v, err := wire.Decode(wire.ChanHTTP, "enrollment.start.request", body)
		if err != nil {
			l.Printf("enroll start: %v", err)
			problem("bad_request")
			return
		}
		req := v.(*wire.EnrollmentStartRequest)
		if usedRIDs[req.RID] {
			l.Printf("enroll start: used")
			problem("conflict")
			return
		}
		usedRIDs[req.RID], started = true, req
		l.Printf("enroll start shown=%v", req.Shown)
		reply(http.StatusCreated, wire.EnrollmentStartResponse{
			EnrollmentID: "enr_installer_test", DeviceCode: protocol.EncodeBase64URL(make([]byte, 32)),
			EnrollChallenge: protocol.EncodeBase64URL(make([]byte, 32)), ExpiresIn: 600, Interval: 1,
		})
	case "/v1/enrollments/reply":
		held, err := os.ReadFile(browserFile)
		if err != nil || started == nil {
			problem("authorization_pending")
			return
		}
		_, _, k, err := secretOf(string(held))
		if err != nil {
			l.Printf("enroll reply: %v", err)
			problem("authorization_pending")
			return
		}
		// The browser checks the machine's message before it answers, as the dashboard does.
		pub, _ := protocol.DecodeBase64URL(started.DevicePub)
		mac, _ := protocol.DecodeBase64URL(started.MAC)
		sealed, _ := protocol.DecodeBase64URL(started.Sealed)
		keys := append(append([]byte(nil), pub...), 0, 0, 0, 0, 0, 0)
		_, hostname, err := k.OpenMachineHello(protocol.LinkHello{Kind: protocol.LinkKindMachine, Keys: keys, MAC: mac, Sealed: sealed})
		if err != nil {
			l.Printf("enroll hello refused: %v", err)
			problem("authorization_pending")
			return
		}
		l.Printf("enroll hello from %s", hostname)
		rep, err := k.EnrolReply(keys, "Firefox on Linux", protocol.LinkEnrol{
			MachineID: "m-installer-test-enrolled", KeyVersion: 1, Owner: "u-installer-test", Tenant: "t-installer-test"})
		if err != nil {
			l.Printf("enroll reply: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		reply(http.StatusOK, wire.LinkReplyResponse{MAC: protocol.EncodeBase64URL(rep.MAC), Sealed: protocol.EncodeBase64URL(rep.Sealed)})
	case "/v1/enrollments/confirm":
		var req struct {
			Decision string `json:"decision"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			l.Printf("enroll confirm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		l.Printf("enroll decision %s", req.Decision)
		_ = os.Remove(browserFile)
		anchor, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		reply(http.StatusOK, wire.EnrollmentConfirmResponse{
			MachineID: "m-installer-test-enrolled", KeyVersion: 1, Account: "person@lem-installer-test.invalid",
			Owner:           wire.Principal{Iss: harnessCP, Sub: "u-installer-test", Ten: "t-installer-test"},
			ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
			PermitAnchors:   []wire.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
		})
	case "/v1/machines/m-installer-test-enrolled/leave/challenge":
		reply(http.StatusOK, wire.MachineLeaveChallengeResponse{Challenge: protocol.EncodeBase64URL(make([]byte, 32))})
	case "/v1/machines/m-installer-test-enrolled/leave":
		v, err := wire.Decode(wire.ChanHTTP, "machine.leave.request", body)
		if err != nil || started == nil {
			problem("bad_request")
			return
		}
		pub, _ := protocol.DecodeBase64URL(started.DevicePub)
		sig, _ := protocol.DecodeBase64URL(v.(*wire.MachineLeaveRequest).Sig)
		msg, err := protocol.MachineLeave{CPOrigin: harnessCP, MachineID: "m-installer-test-enrolled", KeyVersion: 1}.Encode()
		if err != nil || !protocol.VerifyEd25519(pub, msg, sig) {
			l.Printf("leave refused")
			problem("access_denied")
			return
		}
		l.Printf("leave accepted")
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func genCert(args []string) error {
	fs := flag.NewFlagSet("gen-cert", flag.ContinueOnError)
	dir := fs.String("dir", "", "output directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	now := time.Now().Add(-time.Hour)
	ca := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Lem installer test CA (TEST ONLY)"},
		NotBefore: now, NotAfter: now.Add(10 * 365 * 24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	// macOS's trust evaluation (used by Go on darwin) refuses a server
	// certificate valid for more than 825 days.
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "127.0.0.1"},
		NotBefore: now, NotAfter: now.Add(365 * 24 * time.Hour),
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}, DNSNames: []string{"localhost"},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return err
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return err
	}
	for name, blk := range map[string]*pem.Block{
		"ca.crt":     {Type: "CERTIFICATE", Bytes: caDER},
		"server.crt": {Type: "CERTIFICATE", Bytes: leafDER},
		"server.key": {Type: "EC PRIVATE KEY", Bytes: leafKeyDER},
	} {
		if err := os.WriteFile(filepath.Join(*dir, name), pem.EncodeToMemory(blk), 0o644); err != nil {
			return err
		}
	}
	return nil
}
