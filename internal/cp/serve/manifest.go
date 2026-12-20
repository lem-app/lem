// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser cannot pin a page's code against the server that sends it, so a control plane's
// code is checked from outside instead: a release's control-plane tarball carries the list of
// what it serves to browsers (ReleaseManifest), a running control plane publishes the same list
// with its spliced values and the hashes of what it serves (ManifestPath), and
// scripts/verify-served.sh compares a deployment with a signed release.
//
// A line: the SHA-256 of the file as the release holds it, where it is served (d the public
// origin, a and r a frame's label origins, t an own tab's origin, then the path), the file under
// the tarball's share/, and "spliced" for a file whose placeholders the server fills in. A
// running control plane adds the SHA-256 of the spliced bytes it serves, and a "var" line for
// each placeholder. "uncovered" lines name what is served to browsers and not checked.
package serve

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

// Public, on the public origin: the list of what this control plane serves to browsers.
const ManifestPath = "/.well-known/lem-served-manifest"

const manifestHeader = "lem-served v1"

// Shared by every r-origin file at the immutable path; the checker splices it into the path too.
const filesPlaceholder = "__BB_FILES__"

var uncovered = []string{
	"uncovered d:/i/* the invitation page: the dashboard's page with the invitation's preview spliced in per request",
	"uncovered d:/* other paths without a file: the dashboard's page, checked at d:/ only",
	"uncovered headers: no response header is listed, the content security policy among them",
	"uncovered admin: the admin pages, served on the admin socket only, not to the public",
}

type entry struct {
	where   string
	file    string
	spliced bool
}

// ReleaseManifest lists what a control plane with these directories serves to browsers, with
// the hashes of the files as they are on disk. The release build writes it into the
// control-plane tarball, whose own hash the signed release manifest holds.
func ReleaseManifest(dashboardDir, runtimeDir string) ([]byte, error) {
	var raw map[string][32]byte
	if runtimeDir != "" {
		files, names, err := readRuntime(runtimeDir)
		if err != nil {
			return nil, err
		}
		raw = map[string][32]byte{}
		for _, n := range names {
			raw[n] = sha256.Sum256(files[n])
		}
	}
	es, err := entries(dashboardDir, raw)
	if err != nil {
		return nil, err
	}
	var b bytes.Buffer
	b.WriteString(manifestHeader + "\n")
	for _, e := range es {
		b.WriteString(e.line() + "\n")
	}
	for _, u := range uncovered {
		b.WriteString(u + "\n")
	}
	return b.Bytes(), nil
}

type listed struct {
	entry
	sum    [32]byte
	served [32]byte
}

func (l listed) line() string {
	s := fmt.Sprintf("%x %s %s", l.sum, l.where, l.file)
	if l.spliced {
		s += " spliced"
	}
	return s
}

func entries(dashboardDir string, runtime map[string][32]byte) ([]listed, error) {
	var out []listed
	if dashboardDir != "" {
		err := filepath.WalkDir(dashboardDir, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			rel, _ := filepath.Rel(dashboardDir, p)
			rel = filepath.ToSlash(rel)
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(b)
			add := func(where string, spliced bool) {
				out = append(out, listed{entry: entry{where, "dashboard/" + rel, spliced}, sum: sum})
			}
			tab, isTab := strings.CutPrefix(rel, TabDir+"/")
			switch {
			case isTab && tab == TabDocument:
				add("t:/", true)
			case isTab:
				// What TabFile serves: never a document type.
				if ext := strings.ToLower(path.Ext(tab)); ext != "" && !tabDocumentExt[ext] {
					add("t:/"+TabDir+"/"+tab, false)
				}
			case strings.HasPrefix(rel, "__lem/"):
				// The API's paths on the public host: nothing there is the dashboard's.
			case rel == "index.html":
				add("d:/", true)
				add("d:/index.html", true)
			default:
				add("d:/"+rel, false)
			}
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("serve: manifest: %w", err)
		}
	}
	names := make([]string, 0, len(runtime))
	for n := range runtime {
		names = append(names, n)
	}
	sort.Strings(names)
	pages := map[string][]string{"clear.html": {"a:/__bb/clear"}, "label-start.html": {"a:/", "a:/__bb/start"},
		"term.html": {"r:/__bb/term"}}
	for _, n := range names {
		spliced := path.Ext(n) == ".js" || path.Ext(n) == ".html"
		add := func(where string) {
			out = append(out, listed{entry: entry{where, "runtime/" + n, spliced}, sum: runtime[n]})
		}
		for _, w := range pages[n] {
			add(w)
		}
		if allowed("a", n) {
			add("a:" + RuntimePrefix + n)
		}
		if allowed("r", n) {
			add("r:" + RuntimePrefix + n)
			add("r:" + FilesPrefix + filesPlaceholder + "/" + n)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].where < out[j].where })
	return out, nil
}

// The manifest a running control plane serves: the release's lines with the hash of each
// spliced file as served, and what it splices in.
func (s *Server) deployedManifest() ([]byte, error) {
	es, err := entries(s.o.DashboardDir, s.raw)
	if err != nil {
		return nil, err
	}
	var b bytes.Buffer
	b.WriteString(manifestHeader + "\n")
	for _, v := range s.vars() {
		if strings.ContainsAny(v[1], "\r\n") {
			// Not representable on one line: the checker cannot splice it, and says so.
			b.WriteString("var " + v[0] + "\n")
			continue
		}
		b.WriteString("var " + v[0] + " " + v[1] + "\n")
	}
	for _, e := range es {
		l := e.line()
		if e.spliced {
			served, err := s.servedBytes(e.entry)
			if err != nil {
				return nil, err
			}
			l += fmt.Sprintf(" %x", sha256.Sum256(served))
		}
		b.WriteString(l + "\n")
	}
	for _, u := range uncovered {
		b.WriteString(u + "\n")
	}
	return b.Bytes(), nil
}

func (s *Server) servedBytes(e entry) ([]byte, error) {
	if n, ok := strings.CutPrefix(e.file, "runtime/"); ok {
		return s.runtime[n], nil
	}
	b, err := os.ReadFile(filepath.Join(s.o.DashboardDir, filepath.FromSlash(strings.TrimPrefix(e.file, "dashboard/"))))
	if err != nil {
		return nil, fmt.Errorf("serve: manifest: %w", err)
	}
	return []byte(s.splice.Replace(string(b))), nil
}

// Manifest serves the list ManifestPath names. Nothing in it is secret: every value is in the
// pages the server sends anyone.
func (s *Server) Manifest(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	h.Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(s.manifest)
}
