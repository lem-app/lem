// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/host"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	machinesChild   = "LEM_PROBE_MACHINES"
	machinesService = "svc_01J0000000000000000000000E"
	// For one machine by its key, and for all in the network.
	machinesAccess = "mgr_01J0000000000000000000000F"
	machinesToAll  = "mgr_01J0000000000000000000000G"
)

// The deployment under test offers no version at which machines reach each other, and nothing in it can be told to.
// So these run in this binary: the whole control plane and two whole engines, which only a test has offer it. In
// a process of their own, as what a program trusts and how it reaches the network is settled once.
func TestMachinesReachEachOther(t *testing.T) {
	if !turn.Pool("machines").Valid() {
		t.Skip("this control plane does not pass on peer.* yet")
	}
	if os.Getenv(machinesChild) == "" {
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(self, "-test.v", "-test.timeout=10m", "-test.run=^TestMachinesReachEachOther$")
		cmd.Env = append(os.Environ(), machinesChild+"=1")
		out, err := cmd.CombinedOutput()
		t.Logf("%s", out)
		if err != nil {
			t.Fatal(err)
		}
		return
	}
	live.SupportedProto = append(live.SupportedProto, wire.VersionMachines)
	r := newMachinesRig(t)
	asker, holder := r.enrolls("192.0.2.1"), r.enrolls("192.0.2.2")
	until, port := time.Now().Add(time.Hour), freePort(t)
	asker.starts(func(st *state.State) {
		st.Links = append(st.Links, state.Link{ID: machinesAccess, Host: holder.pinned(), Resource: machinesService, Name: "postgres",
			MachineName: "devbox", Listen: &state.Listen{Port: int(port.Port()), Kind: connector.KindTCP}, NotAfter: until, CreatedAt: time.Now().UTC()},
			state.Link{ID: machinesToAll, Host: state.PinnedMachine{Machine: holder.enr.MachineID}, Resource: machinesService, Name: "postgres-of-all",
				MachineName: "devbox", NotAfter: until, CreatedAt: time.Now().UTC()})
	})
	postgres := echoService(t)
	holder.starts(func(st *state.State) {
		st.Resources = append(st.Resources, state.Resource{
			Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindService, ID: machinesService}, Label: "postgres", CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC()},
			Service: &state.ServiceRecord{Spec: resource.AppSpec{Upstream: resource.Upstream{Kind: "loopback", Addr: postgres}},
				Pin: resource.ListenerPin{UID: uint32(os.Getuid())}}})
		st.MachineGrants = append(st.MachineGrants, state.MachineGrant{ID: machinesAccess, Resource: machinesService, NotAfter: until, Display: "laptop",
			Grantee: state.MachineGrantee{Kind: "machine", PinnedMachine: asker.pinned()}, CreatedAt: time.Now().UTC()},
			state.MachineGrant{ID: machinesToAll, Resource: machinesService, NotAfter: until, Display: "All machines",
				Grantee: state.MachineGrantee{Kind: state.GranteeNetwork}, CreatedAt: time.Now().UTC()})
	})

	answers := func(st *dial.Stream) bool {
		word := []byte("still here")
		got := make([]byte, len(word))
		_, err := st.Write(word)
		_, rerr := io.ReadFull(st, got)
		return err == nil && rerr == nil && bytes.Equal(got, word)
	}
	opens := func(access string) *dial.Stream {
		ctx, done := context.WithTimeout(context.Background(), time.Minute)
		defer done()
		st, err := asker.engine.Dialer().Open(ctx, access)
		if err != nil {
			t.Logf("not yet: %v", err)
			return nil
		}
		return st
	}
	reaches := func(access string) bool {
		st := opens(access)
		if st == nil {
			return false
		}
		defer st.Close()
		return answers(st) && asker.engine.Dialer().State(access) == dial.Connected
	}
	both := []string{machinesAccess, machinesToAll}
	first := map[string]int{}
	kept := map[string]*dial.Stream{}
	for _, access := range both {
		Eventually(t, 2*time.Minute, "one machine to reach the other under "+access, func() bool { return reaches(access) })
		first[access], kept[access] = asker.timesConnected(access), opens(access)
	}
	lives := func(what string) {
		t.Helper()
		for _, access := range both {
			if n := first[access]; !answers(kept[access]) || !reaches(access) || asker.timesConnected(access) != n {
				t.Fatalf("%s: the connection under %s ended, or another was made: %d", what, access, asker.timesConnected(access))
			}
		}
	}
	lives("asked again")
	// A program of the user's, by the helper's end of lem connect and by the service's own socket.
	connects := func(service string) (string, error) {
		var out bytes.Buffer
		err := connector.Connect(context.Background(), asker.connect, service, "devbox", strings.NewReader("select 1"), false, &out)
		return out.String(), err
	}
	bySocket := func(service string) (string, error) {
		c, err := net.Dial("unix", filepath.Join(filepath.Dir(asker.connect), connector.ServicesDir, "devbox", service+".sock"))
		if err != nil {
			return "", err
		}
		defer c.Close()
		_, _ = c.Write([]byte("select 2"))
		_ = c.(*net.UnixConn).CloseWrite()
		out, err := io.ReadAll(c)
		return string(out), err
	}
	for _, service := range []string{"postgres", "postgres-of-all"} {
		if out, err := connects(service); err != nil || out != "select 1" {
			t.Errorf("a program that wants %s is given %q, %v", service, out, err)
		}
		if out, err := bySocket(service); err != nil || out != "select 2" {
			t.Errorf("by the socket of %s: %q, %v", service, out, err)
		}
	}
	if rows, err := connector.List(context.Background(), asker.connect); err != nil || len(rows) != 2 ||
		rows[0].State != connector.StateConnected || rows[1].State != connector.StateConnected {
		t.Errorf("listed: %+v %v", rows, err)
	}
	atPort, err := net.Dial("tcp4", port.String())
	if err != nil {
		t.Fatal(err)
	}
	defer atPort.Close()
	_, _ = atPort.Write([]byte("select 3"))
	_ = atPort.(*net.TCPConn).CloseWrite()
	if out, err := io.ReadAll(atPort); err != nil || string(out) != "select 3" {
		t.Errorf("at the port: %q, %v", out, err)
	}
	lives("asked for by programs")
	r.cuts()
	lives("both control sessions gone")
	Eventually(t, time.Minute, "both control sessions again", func() bool {
		return r.dials.Load() >= 4 && len(r.h.Core.Hub.OnlineMachines()) == 2
	})
	lives("both control sessions back")
	r.does("/auth/logout-all")
	lives("the owner signed out everywhere")

	r.b.Login("idp", cptest.Alice.Subject)
	r.b.StepUp(cptest.Alice.Subject)
	r.enrolls("192.0.2.3")
	lives("another machine came into the network")
	r.does("/v1/machines/" + holder.enr.MachineID + "/grants/" + machinesAccess + "/revoke")
	Eventually(t, time.Minute, "the end of a connection whose access the owner took away", func() bool { return asker.engine.Dialer().State(machinesAccess) == dial.Idle })
	Eventually(t, time.Minute, "the machine to give that access up, and no other", func() bool {
		held := holder.store.Snapshot().MachineGrants
		return len(held) == 1 && held[0].ID == machinesToAll
	})
	if _, err := kept[machinesAccess].Read(make([]byte, 1)); err == nil || err == io.EOF {
		t.Errorf("a stream of it: %v", err)
	}
	if reaches(machinesAccess) {
		t.Error("reached once more")
	}
	// What this machine holds is still there, so it is not for it to say that access has ended.
	refused := (*connector.Refusal)(nil)
	if _, err := connects("postgres"); !errors.As(err, &refused) || refused.Code != connector.Refused {
		t.Errorf("a program is told %v", err)
	}
	both = []string{machinesToAll}
	lives("the other access was taken away")

	if err := asker.store.Update(func(st *state.State) error { st.Links = st.Links[1:]; return nil }); err != nil {
		t.Fatal(err)
	}
	asker.engine.Dialer().Recheck()
	if _, err := asker.engine.Dialer().Open(context.Background(), machinesAccess); !errors.Is(err, dial.ErrEnded) {
		t.Errorf("asked for again: %v", err)
	}
	lives("the other link was dropped")

	r.does("/v1/machines/" + asker.enr.MachineID + "/revoke")
	Eventually(t, time.Minute, "the end of a connection whose machine left the network", func() bool { return asker.engine.Dialer().State(machinesToAll) != dial.Connected })
	if _, err := kept[machinesToAll].Read(make([]byte, 1)); err == nil || err == io.EOF {
		t.Errorf("a stream of the machine that left: %v", err)
	}
	if reaches(machinesToAll) {
		t.Error("a machine that was removed reached the service")
	}
}

func freePort(t *testing.T) netip.AddrPort {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).AddrPort()
}

func echoService(t *testing.T) netip.AddrPort {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()
	return l.Addr().(*net.TCPAddr).AddrPort()
}

type machinesRig struct {
	t     *testing.T
	h     *cptest.Harness
	b     *cptest.Browser
	dials atomic.Int32
	// Where its public name answers.
	front string

	mu      sync.Mutex
	control []net.Conn
}

func (r *machinesRig) does(path string) {
	r.t.Helper()
	if resp := r.b.Do(http.MethodPost, path, nil); resp.Status >= 300 {
		r.t.Fatalf("%s: %d %s", path, resp.Status, resp.Body)
	}
}

// newMachinesRig is a control plane under its public name. Engines reach that name over TLS through a proxy, as
// it is in no DNS.
func newMachinesRig(t *testing.T, opts ...func(*cptest.Setup)) *machinesRig {
	t.Helper()
	h := cptest.New(t, append(opts, func(s *cptest.Setup) { s.Server.Now = time.Now })...)
	h.IdP.Set(func(s *oidctest.Settings) { s.Now = time.Now })
	rig := &machinesRig{t: t, h: h, b: h.NewBrowser()}
	front := httptest.NewUnstartedServer(h.Core)
	cert, ca := machinesCertificate(t)
	front.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	front.StartTLS()
	t.Cleanup(front.Close)
	rig.front = front.Listener.Addr().String()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != cptest.Host+":443" {
			http.Error(w, "nothing else is proxied", http.StatusForbidden)
			return
		}
		up, err := net.Dial("tcp", front.Listener.Addr().String())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer up.Close()
		rig.keep(up)
		w.WriteHeader(http.StatusOK)
		down, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer down.Close()
		go func() { _, _ = io.Copy(up, down); _ = up.Close() }()
		_, _ = io.Copy(down, up)
	}))
	t.Cleanup(proxy.Close)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	t.Setenv("NO_PROXY", "")
	t.Setenv(tlstrust.CAFileEnv, ca)
	rig.b.Login("idp", cptest.Alice.Subject)
	rig.b.StepUp(cptest.Alice.Subject)
	return rig
}

func (r *machinesRig) keep(c net.Conn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.control = append(r.control, c)
	r.dials.Add(1)
}

// cuts takes the control sessions there are away from the engines, which come back by themselves.
func (r *machinesRig) cuts() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.control {
		_ = c.Close()
	}
	r.control = nil
}

func machinesCertificate(t *testing.T) (tls.Certificate, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{cptest.Host}, IsCA: true, BasicConstraintsValid: true,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, ca
}

type probedMachine struct {
	r      *machinesRig
	dir    *devstate.Dir
	key    *devstate.DeviceKey
	enr    *devstate.Enrollment
	store  *state.Store
	engine *host.Engine
	// Where its programs ask for the services of others.
	connect string

	mu   sync.Mutex
	made map[string]int // connections to other machines, by the access
}

func (m *probedMachine) timesConnected(access string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.made[access]
}

func (m *probedMachine) Write(line []byte) (int, error) {
	for _, access := range []string{machinesAccess, machinesToAll} {
		if bytes.Contains(line, []byte("machine access "+access+": connected")) {
			m.mu.Lock()
			m.made[access]++
			m.mu.Unlock()
		}
	}
	return os.Stderr.Write(line)
}

func (r *machinesRig) enrolls(ip string) *probedMachine {
	t := r.t
	t.Helper()
	dir, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	e := r.h.NewEngine(ip)
	der, err := x509.MarshalPKCS8PrivateKey(e.Priv)
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.WriteFile(devstate.KeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})); err != nil {
		t.Fatal(err)
	}
	key, err := dir.LoadKey()
	if err != nil {
		t.Fatal(err)
	}
	c := cptest.Enroll(t, r.b, e)
	enr := &devstate.Enrollment{CPOrigin: cptest.Origin, MachineID: c.MachineID, KeyVersion: c.KeyVersion, ContinuityToken: c.ContinuityToken,
		Owner: devstate.Owner{Iss: c.Owner.Iss, Sub: c.Owner.Sub, Ten: c.Owner.Ten}}
	for _, a := range c.PermitAnchors {
		enr.PermitAnchors = append(enr.PermitAnchors, devstate.Anchor{Kid: a.Kid, Pub: a.Pub})
	}
	if _, err := state.Create(dir.Path()); err != nil {
		t.Fatal(err)
	}
	if err := dir.SaveEnrollment(enr); err != nil {
		t.Fatal(err)
	}
	return &probedMachine{r: r, dir: dir, key: key, enr: enr, made: map[string]int{}}
}

func (m *probedMachine) pinned() state.PinnedMachine {
	pub := m.key.Public()
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub[:])
	if err != nil {
		m.r.t.Fatal(err)
	}
	id := key.ID()
	return state.PinnedMachine{Machine: m.enr.MachineID, KeyVersion: m.enr.KeyVersion, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(id[:])}
}

func (m *probedMachine) starts(holds func(*state.State)) {
	t := m.r.t
	t.Helper()
	store, opened, err := state.Open(m.dir.Path(), true, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Update(func(st *state.State) error { holds(st); return nil }); err != nil {
		t.Fatal(err)
	}
	var running atomic.Pointer[host.Engine]
	ctx, cancel := context.WithCancel(context.Background())
	res, err := resources.New(ctx, resources.Config{MachineID: m.enr.MachineID, Owner: m.enr.Principal(), Store: store, Opened: opened,
		EngineUID: uint32(os.Getuid()), CPNow: func() (time.Time, bool) {
			if a := running.Load(); a != nil {
				return a.CPNow()
			}
			return time.Time{}, false
		}})
	if err != nil {
		t.Fatal(err)
	}
	m.connect = filepath.Join(t.TempDir(), "lem", "connect.sock")
	cfg := host.Config{ConnectSocket: m.connect, Dir: m.dir, Key: m.key, Enrollment: m.enr, Policy: store, Resources: host.FromManager(res), EngineVersion: "lem-test",
		Logger: log.New(m, m.enr.MachineID+": ", 0)}
	cfg.OfferMachines()
	engine, err := host.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	running.Store(engine)
	m.store, m.engine = store, engine
	over := make(chan struct{}, 2)
	go func() { res.Run(ctx); over <- struct{}{} }()
	go func() { _ = engine.Run(ctx); over <- struct{}{} }()
	t.Cleanup(func() {
		cancel()
		<-over
		<-over
		res.Close()
	})
}
