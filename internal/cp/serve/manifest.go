// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser cannot pin a page's code against the server that sends it, so a control plane's
// code is checked from outside instead: a release's control-plane tarball carries the list of
// what it serves to browsers (ReleaseManifest), a running control plane publishes the same list
// with the values it splices in (ManifestPath), and scripts/verify-served.sh compares a
// deployment with a signed release.
//
// The lines after the header:
//
//	<sha256> <where> <file> [spliced]   a file: its hash as the release holds it, where it is
//	                                    served (d the public origin, a and r a frame's label
//	                                    origins, t an own tab's origin, then the path), the file
//	                                    under the tarball's share/, and "spliced" for a file
//	                                    whose placeholders the server fills in
//	pinned <name>...                    the response headers compared; one absent from a
//	                                    path's header lines must be absent there
//	header <where> <name> <template>    a pinned header at a path, with placeholders
//	uncovered <words>                   what is served to browsers and not checked
//	var <placeholder> <value>           a running control plane's spliced values only
package serve

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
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

// The label the checker fetches a, r and t paths under: any label is served alike.
const checkLabel = "aaaaaaaaaaaaaaaaaaaa"

var uncovered = []string{
	"uncovered *: any path not listed; a document served there runs with that origin's authority",
	"uncovered *: a listed path asked with a query string",
	"uncovered d:/* other paths without a file: the dashboard's page, checked at d:/ and d:/workspaces/x only",
	"uncovered a:/* other paths outside /__bb/: label-start.html in a frame, checked at a:/ and a:/x only; label-open.html at top level, checked at a:/__bb/open only",
	"uncovered d:/i/* the invitation page: the dashboard's page with the invitation's preview spliced in per request",
	"uncovered d:/auth/* d:/v1/* d:/__lem/*: the API, and the pages it writes itself (the sign-in refusal, the cookie-clearing page, own-tab navigations)",
	"uncovered *: the refusal page every origin answers what it does not serve with",
	"uncovered t:/ for a live tab: its frame-src names that tab's frame; checked for a tab that does not exist",
	"uncovered headers: only the pinned names; ETag, Last-Modified, Vary and Content-Encoding vary with the build and the request",
	"uncovered admin: the admin pages, served on the admin socket only, not to the public",
}

// Compared at every listed path, as values or as absent.
var pinned = []string{"Cache-Control", "Content-Security-Policy", "Content-Security-Policy-Report-Only", "Content-Type",
	"Cross-Origin-Embedder-Policy", "Cross-Origin-Opener-Policy", "Cross-Origin-Resource-Policy", "Link",
	"Origin-Agent-Cluster", "Permissions-Policy", "Referrer-Policy", "Refresh", "Service-Worker-Allowed", "Set-Cookie",
	"Speculation-Rules", "X-Content-Type-Options", "X-Frame-Options", "X-Robots-Tag"}

// The headers are rendered with these values, then each is replaced by its placeholder, the
// tab's frame ancestor first: it holds the others.
const (
	sentinelHost   = "public.sentinel.invalid"
	sentinelSuffix = "suffix.sentinel.invalid"
	sentinelPort   = 65535
)

var headerPlaceholders = strings.NewReplacer(
	" https://t"+checkLabel+"."+sentinelSuffix+":65535", "__LEM_TAB_ANCESTOR__",
	sentinelSuffix, "__LEM_ORIGIN_SUFFIX__",
	":65535", "__LEM_COLON_PORT__",
	sentinelHost, "__LEM_PUBLIC_HOST__")

type entry struct {
	where   string
	file    string
	spliced bool
	sum     [32]byte
}

// ReleaseManifest lists what a control plane with these directories serves to browsers, with
// the hashes of the files as they are on disk. The release build writes it into the
// control-plane tarball, whose own hash the signed release manifest holds.
func ReleaseManifest(dashboardDir, runtimeDir string) ([]byte, error) {
	if dashboardDir == "" || runtimeDir == "" {
		return nil, errors.New("serve: manifest: a dashboard and a runtime directory are both needed")
	}
	s, err := newServer(Options{PublicOrigin: "https://" + sentinelHost, Suffix: sentinelSuffix, Port: sentinelPort,
		DashboardDir: dashboardDir, RuntimeDir: runtimeDir, OwnTab: true})
	if err != nil {
		return nil, err
	}
	files, names, err := readRuntime(runtimeDir)
	if err != nil {
		return nil, err
	}
	raw := map[string][32]byte{}
	for _, n := range names {
		raw[n] = sha256.Sum256(files[n])
	}
	es, err := entries(dashboardDir, raw)
	if err != nil {
		return nil, err
	}
	have := map[string]bool{}
	for _, e := range es {
		have[e.where] = true
	}
	for _, w := range []string{"d:/", "r:/__bb/term"} {
		if !have[w] {
			return nil, fmt.Errorf("serve: manifest: nothing is served at %s: not a whole dashboard and runtime", w)
		}
	}
	var b bytes.Buffer
	b.WriteString(manifestHeader + "\n")
	for _, e := range es {
		fmt.Fprintf(&b, "%x %s %s", e.sum, e.where, e.file)
		if e.spliced {
			b.WriteString(" spliced")
		}
		b.WriteString("\n")
	}
	b.WriteString("pinned " + strings.Join(pinned, " ") + "\n")
	for _, e := range es {
		h := s.sentinelHeaders(e.where)
		for _, name := range pinned {
			vs := h.Values(name)
			if len(vs) > 1 {
				return nil, fmt.Errorf("serve: manifest: %s: %d %s headers", e.where, len(vs), name)
			}
			if len(vs) == 1 {
				fmt.Fprintf(&b, "header %s %s %s\n", e.where, name, headerPlaceholders.Replace(vs[0]))
			}
		}
	}
	for _, u := range uncovered {
		b.WriteString(u + "\n")
	}
	return b.Bytes(), nil
}

// The headers the server sends at where, with the sentinel options.
func (s *Server) sentinelHeaders(where string) http.Header {
	o, p, _ := strings.Cut(where, ":")
	p = strings.ReplaceAll(p, filesPlaceholder, s.files)
	host := sentinelHost
	if o != "d" {
		host = o + checkLabel + "." + sentinelSuffix + ":65535"
	}
	r := httptest.NewRequest(http.MethodGet, "https://"+host+p, nil)
	r.Header.Set("Sec-Fetch-Dest", "iframe")
	w := httptest.NewRecorder()
	switch {
	case o == "d":
		s.Dashboard(w, r)
	case o == "t" && p == "/":
		s.TabShell(w, r, "https://t"+checkLabel+"."+sentinelSuffix+":65535", "")
	case o == "t":
		s.TabFile(w, r, strings.TrimPrefix(p, "/"+TabDir+"/"))
	default:
		s.Label(w, r, o)
	}
	return w.Result().Header
}

func entries(dashboardDir string, runtime map[string][32]byte) ([]entry, error) {
	var out []entry
	err := filepath.WalkDir(dashboardDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(dashboardDir, p)
		rel = filepath.ToSlash(rel)
		if _, ok := contentTypes[path.Ext(rel)]; !ok {
			return fmt.Errorf("%q: no fixed content type for its extension", rel)
		}
		for _, c := range []byte(rel) {
			// A line is split at spaces, and the checker builds URLs of these names.
			if c <= ' ' || c >= 0x7f {
				return fmt.Errorf("%q: a file name with a space, a control character or a non-ASCII byte", rel)
			}
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(b)
		add := func(where string, spliced bool) {
			out = append(out, entry{where, "dashboard/" + rel, spliced, sum})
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
			// A path with no file: the same page.
			add("d:/workspaces/x", true)
		default:
			add("d:/"+rel, false)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("serve: manifest: %w", err)
	}
	joined, _, err := readJoined(dashboardDir, runtime)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(runtime))
	for n := range runtime {
		names = append(names, n)
	}
	sort.Strings(names)
	// label-start.html is every a path outside /__bb/: checked at two.
	pages := map[string][]string{"clear.html": {"a:/__bb/clear"}, "label-start.html": {"a:/", "a:/__bb/start", "a:/x"},
		openPageFile: {"a:" + OpenPath}, "machine.html": {"r:/__bb/machine"}, "term.html": {"r:/__bb/term"}}
	for _, n := range names {
		spliced := path.Ext(n) == ".js" || path.Ext(n) == ".html"
		add := func(where string) {
			out = append(out, entry{where, "runtime/" + n, spliced, runtime[n]})
		}
		for _, w := range pages[n] {
			add(w)
		}
		if allowed("a", n) {
			add("a:" + RuntimePrefix + n)
		}
		if allowed("r", n) {
			add("r:" + RuntimePrefix + n)
			where := "r:" + FilesPrefix + filesPlaceholder + "/" + n
			if b, ok := joined[n]; ok {
				out = append(out, entry{where, "dashboard/" + TermDir + "/" + n, true, sha256.Sum256(b)})
			} else {
				add(where)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].where < out[j].where })
	return out, nil
}

// The manifest a running control plane serves: the release's, with what it splices in.
func (s *Server) deployedManifest() ([]byte, error) {
	rel, err := ReleaseManifest(s.o.DashboardDir, s.o.RuntimeDir)
	if err != nil {
		return nil, err
	}
	var b bytes.Buffer
	b.WriteString(manifestHeader + "\n")
	for _, v := range s.vars() {
		if strings.ContainsAny(v[1], "\r\n\t") {
			// Not representable on one line: the checker refuses the list, and says so.
			b.WriteString("var " + v[0] + "\n")
			continue
		}
		b.WriteString("var " + v[0] + " " + v[1] + "\n")
	}
	b.Write(rel[len(manifestHeader)+1:])
	return b.Bytes(), nil
}

// Manifest serves the list ManifestPath names. Nothing in it is secret: every value is in the
// pages the server sends anyone.
func (s *Server) Manifest(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	h.Set("Access-Control-Allow-Origin", "*")
	if s.manifest == nil {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("This control plane publishes no list of what it serves.\n"))
		return
	}
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(s.manifest)
}
