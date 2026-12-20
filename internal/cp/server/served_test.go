// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"io/fs"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/serve"
)

// The runtime as the release ships it: the tree's own.
var runtimeDir = func() string {
	p, err := filepath.Abs("../../control/web")
	if err != nil {
		panic(err)
	}
	return p
}()

func servedDash(t *testing.T) string {
	t.Helper()
	dash := t.TempDir()
	page := "<!doctype html><title>Lem</title>" + strings.Join([]string{"__LEM_ORIGIN_SUFFIX__", "__LEM_PROVIDERS__",
		"__LEM_ORIGIN_PORT__", "__BB_BUILD__", "__LEM_INSTALL__", "__LEM_SITE__", "__LEM_STAGING__"}, "|") +
		"<script src=\"/assets/app.js\"></script>\n"
	for name, body := range map[string]string{
		"index.html":                 page,
		"assets/app.js":              "console.log('dashboard');\n",
		"assets/app.css":             "body{}",
		"favicon.png":                "\x89PNG\r\n\x1a\n\x00\x01",
		"__lem/tab/tab.html":         "<!doctype html>__LEM_PUBLIC_ORIGIN__ __LEM_ORIGIN_SUFFIX__ __BB_BUILD__",
		"__lem/tab/assets/tab.js":    "console.log('tab');",
		"__lem/tab/assets/tab.svg":   "<svg/>",
		"__lem/not-the-dashboard.js": "never served",
	} {
		p := filepath.Join(dash, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dash
}

func servedHarness(t *testing.T, dash string) *cptest.Harness {
	return cptest.New(t, func(s *cptest.Setup) {
		s.Config.RuntimeDir = runtimeDir
		s.Config.DashboardDir = dash
		s.Config.OwnTabsEnabled = true
		s.Config.OriginSuffix = cptest.CrossSiteSuffix
	})
}

type servedLine struct{ sum, where, file, served string }

func parseServed(t *testing.T, b []byte) (vars map[string]string, lines []servedLine) {
	t.Helper()
	vars = map[string]string{}
	for _, l := range strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")[1:] {
		f := strings.Split(l, " ")
		switch f[0] {
		case "uncovered":
		case "var":
			vars[f[1]] = strings.Join(f[2:], " ")
		default:
			sl := servedLine{sum: f[0], where: f[1], file: f[2]}
			if len(f) == 5 && f[3] == "spliced" {
				sl.served = f[4]
			} else if len(f) != 3 {
				t.Fatalf("malformed line %q", l)
			}
			lines = append(lines, sl)
		}
	}
	return vars, lines
}

func hexSum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// What differs between the list a control plane serves and what it serves at each path.
func servedMismatches(t *testing.T, h *cptest.Harness) []string {
	t.Helper()
	resp := h.Do(cptest.Request{Method: http.MethodGet, Path: serve.ManifestPath})
	if resp.Status != http.StatusOK || !strings.HasPrefix(string(resp.Body), "lem-served v1\n") {
		t.Fatalf("%s: %d %q", serve.ManifestPath, resp.Status, resp.Body)
	}
	vars, lines := parseServed(t, resp.Body)
	label := "aaaaaaaaaaaaaaaaaaaa." + cptest.CrossSiteSuffix
	var bad []string
	for _, l := range lines {
		o, p, _ := strings.Cut(l.where, ":")
		p = strings.ReplaceAll(p, "__BB_FILES__", vars["__BB_FILES__"])
		req := cptest.Request{Method: http.MethodGet, Path: p, Header: http.Header{}}
		switch o {
		case "d":
		case "a", "r":
			req.Host = o + label
			req.Header.Set("Sec-Fetch-Dest", "iframe")
		case "t":
			req.Host = "t" + label
			if p == "/" {
				req.Header.Set("Sec-Fetch-Dest", "document")
				req.Header.Set("Sec-Fetch-Mode", "navigate")
			}
		default:
			t.Fatalf("unknown origin in %q", l.where)
		}
		got := h.Do(req)
		want := l.sum
		if l.served != "" {
			want = l.served
		}
		if got.Status != http.StatusOK || hexSum(got.Body) != want {
			bad = append(bad, fmt.Sprintf("%s: %d %s, listed %s", l.where, got.Status, hexSum(got.Body), want))
		}
	}
	return bad
}

// Every file the control plane serves to browsers is on its list with the hash of what it
// serves, and the list without the spliced hashes and values is the release's.
func TestServedManifestIsWhatIsServed(t *testing.T) {
	dash := servedDash(t)
	h := servedHarness(t, dash)
	if bad := servedMismatches(t, h); len(bad) > 0 {
		t.Fatalf("served files differ from the list:\n%s", strings.Join(bad, "\n"))
	}

	resp := h.Do(cptest.Request{Method: http.MethodGet, Path: serve.ManifestPath})
	vars, lines := parseServed(t, resp.Body)
	rel, err := serve.ReleaseManifest(dash, runtimeDir)
	if err != nil {
		t.Fatal(err)
	}
	var claimed []string
	for _, l := range strings.Split(string(resp.Body), "\n") {
		f := strings.Split(l, " ")
		if f[0] == "var" {
			continue
		}
		if len(f) == 5 && f[3] == "spliced" {
			l = strings.Join(f[:4], " ")
		}
		claimed = append(claimed, l)
	}
	if got := strings.Join(claimed, "\n"); got != string(rel) {
		t.Fatalf("the served list is not the release's:\n%s\nrelease:\n%s", got, rel)
	}

	// The checker's model: the release's file with the published values spliced in, in one
	// pass, is what is served.
	var args []string
	for k, v := range vars {
		args = append(args, k, v)
	}
	splice := strings.NewReplacer(args...)
	seen := map[string]bool{}
	for _, l := range lines {
		if l.served == "" {
			continue
		}
		dir, name, _ := strings.Cut(l.file, "/")
		root := runtimeDir
		if dir == "dashboard" {
			root = dash
		}
		b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(name)))
		if err != nil {
			t.Fatal(err)
		}
		if hexSum([]byte(splice.Replace(string(b)))) != l.served {
			t.Errorf("%s: the release's %s spliced with the published values is not what is served", l.where, l.file)
		}
		seen[l.where] = true
	}
	for _, w := range []string{"d:/", "t:/", "a:/__bitbang__/lem-config.js", "a:/__bitbang__/label-sw.js", "r:/__bb/term"} {
		if !seen[w] {
			t.Errorf("%s is not listed as spliced", w)
		}
	}
	for _, l := range lines {
		if strings.Contains(l.file, "not-the-dashboard") || strings.HasSuffix(l.file, ".svg") || strings.Contains(l.file, "/test/") {
			t.Errorf("%s is listed, and never served", l.file)
		}
	}
}

// One byte changed in a served file after the list was made is a difference.
func TestServedManifestCatchesAChangedFile(t *testing.T) {
	dash := servedDash(t)
	h := servedHarness(t, dash)
	if err := os.WriteFile(filepath.Join(dash, "assets", "app.js"), []byte("console.log('dashboarD');\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	bad := servedMismatches(t, h)
	if len(bad) != 1 || !strings.HasPrefix(bad[0], "d:/assets/app.js:") {
		t.Fatalf("want the one changed file, got %q", bad)
	}
}

// scripts/verify-served.sh against a control plane over TLS, as a release's checker runs it.
func TestVerifyServedScript(t *testing.T) {
	script, err := filepath.Abs("../../../scripts/verify-served.sh")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(script); err != nil {
		t.Fatalf("the checker: %v", err)
	}
	for _, tool := range []string{"bash", "curl", "sha256sum", "tar", "gzip", "awk", "truncate", "od"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("%s is needed to run the checker: %v", tool, err)
		}
	}
	dash := servedDash(t)
	h := servedHarness(t, dash)

	dir := t.TempDir()
	cert := selfSigned(t, dir, cptest.Host, "*."+cptest.CrossSiteSuffix)
	srv := httptest.NewUnstartedServer(h.Core)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	curlHome := filepath.Join(dir, "home")
	if err := os.MkdirAll(curlHome, 0o755); err != nil {
		t.Fatal(err)
	}
	addr := strings.TrimPrefix(srv.URL, "https://")
	if err := os.WriteFile(filepath.Join(curlHome, ".curlrc"), []byte("connect-to = \"::"+addr+"\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	release := func(tamper func(share string)) string {
		share := filepath.Join(t.TempDir(), "share")
		copyTree(t, dash, filepath.Join(share, "dashboard"))
		copyTree(t, runtimeDir, filepath.Join(share, "runtime"))
		m, err := serve.ReleaseManifest(filepath.Join(share, "dashboard"), filepath.Join(share, "runtime"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(share, "served-manifest.txt"), m, 0o644); err != nil {
			t.Fatal(err)
		}
		if tamper != nil {
			tamper(share)
		}
		out := t.TempDir()
		name := "lem-control_9.9.9_linux_amd64.tar.gz"
		tgz := tarGz(t, filepath.Dir(share))
		if err := os.WriteFile(filepath.Join(out, name), tgz, 0o644); err != nil {
			t.Fatal(err)
		}
		manifest := fmt.Sprintf("lem-release v3\nversion 9.9.9\ncommit %s\ndate 2026-12-20\nfile %s %d %s\n",
			strings.Repeat("a", 40), hexSum(tgz), len(tgz), name)
		if err := os.WriteFile(filepath.Join(out, "lem-release.txt"), []byte(manifest), 0o644); err != nil {
			t.Fatal(err)
		}
		return out
	}
	run := func(rel string) (string, int) {
		cmd := exec.Command("bash", script, cptest.Origin, "--release-dir", rel, "--no-signature")
		cmd.Env = append(os.Environ(), "CURL_HOME="+curlHome, "HOME="+curlHome, "XDG_CONFIG_HOME="+curlHome,
			"CURL_CA_BUNDLE="+filepath.Join(dir, "ca.pem"))
		out, err := cmd.CombinedOutput()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		return string(out), code
	}

	out, code := run(release(nil))
	if code != 0 || !strings.Contains(out, "SAME:") {
		t.Fatalf("an unchanged deployment: exit %d\n%s", code, out)
	}
	t.Log(out)
	// The release's spliced file differs from what is served by one byte.
	rel := release(func(share string) {
		p := filepath.Join(share, "runtime", "lem-config.js")
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		b = bytes.Replace(b, []byte("export const BUILD"), []byte("export const BUILd"), 1)
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
		m, err := serve.ReleaseManifest(filepath.Join(share, "dashboard"), filepath.Join(share, "runtime"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(share, "served-manifest.txt"), m, 0o644); err != nil {
			t.Fatal(err)
		}
	})
	if out, code := run(rel); code != 1 || !strings.Contains(out, "DIFFERS: a:/__bitbang__/lem-config.js") {
		t.Fatalf("a changed spliced file: exit %d\n%s", code, out)
	}
	// The deployment serves one changed byte of a file served as it is.
	if err := os.WriteFile(filepath.Join(dash, "assets", "app.js"), []byte("console.log('dashboarD');\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, code = run(release(func(share string) {
		if err := os.WriteFile(filepath.Join(share, "dashboard", "assets", "app.js"), []byte("console.log('dashboard');\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		m, err := serve.ReleaseManifest(filepath.Join(share, "dashboard"), filepath.Join(share, "runtime"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(share, "served-manifest.txt"), m, 0o644); err != nil {
			t.Fatal(err)
		}
	}))
	if code != 1 || !strings.Contains(out, "DIFFERS: d:/assets/app.js (plain)") || !strings.Contains(out, "DIFFERS: d:/assets/app.js (gzip)") {
		t.Fatalf("a changed served file: exit %d\n%s", code, out)
	}
}

func selfSigned(t *testing.T, dir string, names ...string) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: names[0]}, DNSNames: names,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ca.pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func copyTree(t *testing.T, from, to string) {
	t.Helper()
	err := filepath.WalkDir(from, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		if d.IsDir() {
			if rel == "test" {
				return fs.SkipDir
			}
			return os.MkdirAll(filepath.Join(to, rel), 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(to, rel), b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
}

// root/share as the control-plane tarball holds it, under lem-control/.
func tarGz(t *testing.T, root string) []byte {
	t.Helper()
	var buf bytes.Buffer
	z := gzip.NewWriter(&buf)
	tw := tar.NewWriter(z)
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if err := tw.WriteHeader(&tar.Header{Name: "lem-control/" + filepath.ToSlash(rel), Mode: 0o644, Size: int64(len(b)),
			Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err = tw.Write(b)
		return err
	})
	if err == nil {
		err = tw.Close()
	}
	if err == nil {
		err = z.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
