// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The runtime never derives the configured origins from location: they are spliced in at start.
package serve

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// Always answered here, never by an app.
const (
	PagePrefix    = "/__bb/"
	RuntimePrefix = "/__bitbang__/"
	WorkerPath    = RuntimePrefix + "label-sw.js"
	FilesPrefix   = RuntimePrefix + "b/"
	// Where the label worker asks for the page of a top-level load, naming no path of the app's.
	OpenPath = PagePrefix + "open"
)

type Options struct {
	PublicOrigin string
	Suffix       string
	Port         int
	DashboardDir string
	RuntimeDir   string
	Providers    []Provider
	OwnTab       bool
	Staging      string
}

type Provider struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	// "google" or "github" for that platform's own issuer, else absent.
	Mark string `json:"mark,omitempty"`
}

type Server struct {
	o     Options
	build string
	// The terminal frame's files are served under FilesPrefix+files+"/" as well, immutable: files
	// is a hash of the bytes served, so it changes with the files and with every setting spliced
	// into them, and a browser never holds two builds' files at one path.
	files   string
	runtime map[string][]byte
	// The terminal frame's scripts as the dashboard's build joins them, a few files in place of a
	// module each: what the files' path serves under these names. Empty for a build without them.
	joined map[string][]byte
	// The runtime's files compressed, where that pays, and the dashboard's as they are asked for.
	gz, joinedGz map[string][]byte
	assets       sync.Map
	dashCSP      string
	// The policy of label-open.html: its own script by hash, and no other.
	openCSP string
	frameD  string
	splice  *strings.Replacer
	// The list ManifestPath serves, nil when there is none.
	manifest []byte
	// The dashboard's built font files by weight, by their content-hashed paths.
	fonts map[int]string
}

var runtimeExt = map[string]bool{".js": true, ".css": true, ".html": true, ".png": true, ".svg": true, ".woff2": true}

func New(o Options) (*Server, error) {
	s, err := newServer(o)
	if err != nil {
		return nil, err
	}
	if o.DashboardDir != "" && o.RuntimeDir != "" {
		if len(s.joined) == 0 {
			slog.Warn("serve: the dashboard's build has no " + TermDir + ": a terminal loads each of its modules by itself")
		}
		var err error
		if s.manifest, err = s.deployedManifest(); err != nil {
			// Served all the same: a checker is told there is no list, and the log says why.
			slog.Warn("serve: no list of what is served at "+ManifestPath, "err", err)
		}
	}
	return s, nil
}

func newServer(o Options) (*Server, error) {
	s := &Server{o: o, runtime: map[string][]byte{}, joined: map[string][]byte{}, gz: map[string][]byte{},
		joinedGz: map[string][]byte{}, frameD: o.PublicOrigin}
	if o.RuntimeDir != "" {
		if err := s.loadRuntime(); err != nil {
			return nil, err
		}
	} else {
		s.splice = s.replacer()
	}
	if o.DashboardDir != "" {
		if fi, err := os.Stat(filepath.Join(o.DashboardDir, "index.html")); err != nil || fi.IsDir() {
			return nil, fmt.Errorf("serve: %s has no index.html", o.DashboardDir)
		}
		// The build names each file by its content, so a path is fixed for as long as this runs.
		s.fonts = map[int]string{}
		for weight, name := range map[int]string{400: "Regular", 500: "Medium", 600: "SemiBold"} {
			m, _ := filepath.Glob(filepath.Join(o.DashboardDir, "assets", "InstrumentSans-"+name+"-*.woff2"))
			if len(m) == 1 {
				s.fonts[weight] = "/assets/" + filepath.Base(m[0])
			}
		}
	}
	port := ""
	if o.Port != 0 {
		port = ":" + strconv.Itoa(o.Port)
	}
	s.dashCSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
		"connect-src 'self' wss://" + strings.TrimPrefix(o.PublicOrigin, "https://") + "; " +
		"frame-src https://*." + o.Suffix + port + "; worker-src 'none'; object-src 'none'; base-uri 'none'; " +
		"form-action 'self'; frame-ancestors 'none'"
	return s, nil
}

// Fonts is the paths the dashboard serves its font files at, by weight.
func (s *Server) Fonts() map[int]string { return s.fonts }

func (s *Server) loadRuntime() error {
	files, names, err := readRuntime(s.o.RuntimeDir)
	if err != nil {
		return err
	}
	joined, joinedNames, err := readJoined(s.o.DashboardDir, files)
	if err != nil {
		return err
	}
	h := sha256.New()
	for _, n := range names {
		fmt.Fprintf(h, "%s\x00%d\x00", n, len(files[n]))
		h.Write(files[n])
	}
	s.build = hex.EncodeToString(h.Sum(nil))[:12]
	s.splice = s.replacer()
	served := sha256.New()
	for _, n := range names {
		b := files[n]
		if path.Ext(n) == ".js" {
			b = []byte(s.splice.Replace(string(b)))
		}
		if path.Ext(n) != ".html" {
			fmt.Fprintf(served, "%s\x00%d\x00", n, len(b))
			served.Write(b)
		}
		s.runtime[n] = b
	}
	for _, n := range joinedNames {
		b := []byte(s.splice.Replace(string(joined[n])))
		fmt.Fprintf(served, "joined %s\x00%d\x00", n, len(b))
		served.Write(b)
		s.joined[n] = b
		if z := zipped(n, b); z != nil {
			s.joinedGz[n] = z
		}
	}
	// The pages name the files' path, so they are spliced once it is known; no file served at
	// it is a page.
	s.files = hex.EncodeToString(served.Sum(nil))[:12]
	s.splice = s.replacer()
	for n, b := range s.runtime {
		if path.Ext(n) == ".html" {
			b = []byte(s.splice.Replace(string(b)))
			s.runtime[n] = b
		}
		if n == openPageFile {
			if s.openCSP, err = openPolicy(b); err != nil {
				return err
			}
		}
		if z := zipped(n, b); z != nil {
			s.gz[n] = z
		}
	}
	return nil
}

// Under the dashboard's build (web/dashboard/term-page.ts); D never serves it, as with TabDir.
const TermDir = "__lem/term"

// The terminal frame's joined scripts, each in place of one of runtime's, and their names, sorted;
// none where the build made none.
func readJoined[T any](dashboardDir string, runtime map[string]T) (map[string][]byte, []string, error) {
	files := map[string][]byte{}
	if dashboardDir == "" {
		return files, nil, nil
	}
	dir := filepath.Join(dashboardDir, filepath.FromSlash(TermDir))
	if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
		return files, nil, nil
	}
	files, names, err := readRuntime(dir)
	if err != nil {
		return nil, nil, err
	}
	for _, n := range names {
		if _, ok := runtime[n]; !ok || path.Ext(n) != ".js" || !allowed("r", n) {
			return nil, nil, fmt.Errorf("serve: %s/%s is not a script of the terminal's page", TermDir, n)
		}
	}
	return files, names, nil
}

// The files of a runtime directory the server loads, by their slash-separated names, sorted.
func readRuntime(dir string) (map[string][]byte, []string, error) {
	var names []string
	files := map[string][]byte{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if rel == "test" || rel == "plugins" {
				return fs.SkipDir
			}
			return nil
		}
		if !runtimeExt[path.Ext(rel)] || strings.HasSuffix(rel, ".d.ts") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		files[rel] = b
		names = append(names, rel)
		return nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("serve: runtime: %w", err)
	}
	sort.Strings(names)
	return files, names, nil
}

// Every value is validated configuration, so none needs escaping in HTML or a JS string.
func (s *Server) replacer() *strings.Replacer {
	var args []string
	for _, v := range s.vars() {
		args = append(args, v[0], v[1])
	}
	return strings.NewReplacer(args...)
}

// The placeholders and what is spliced in for each, in the order the manifest names them.
func (s *Server) vars() [][2]string {
	port := ""
	if s.o.Port != 0 {
		port = strconv.Itoa(s.o.Port)
	}
	ownTab := ""
	if s.o.OwnTab {
		ownTab = "on"
	}
	return [][2]string{{"__BB_BUILD__", s.build}, {"__BB_FILES__", s.files}, {"__LEM_PUBLIC_ORIGIN__", s.o.PublicOrigin},
		{"__LEM_ORIGIN_SUFFIX__", s.o.Suffix}, {"__LEM_ORIGIN_PORT__", port}, {"__LEM_OWN_TAB__", ownTab},
		{"__LEM_PROVIDERS__", providersAttr(s.o.Providers)},
		{"__LEM_INSTALL__", html.EscapeString(InstallCommand(s.o.PublicOrigin))},
		{"__LEM_SITE__", Site(s.o.PublicOrigin)}, {"__LEM_STAGING__", html.EscapeString(s.o.Staging)}}
}

// Must match the URL in install.sh's own header.
const InstallScriptURL = "https://lem.gg/install.sh"

// Must match the engine's enroll.DefaultCPOrigin.
const HostedOrigin = "https://app.lem.gg"

const HostedSite = "https://lem.gg"

func Site(publicOrigin string) string {
	if publicOrigin == HostedOrigin {
		return HostedSite
	}
	return ""
}

// The dashboard shows it. Nothing in it is secret.
func StagingMeta(commit, image string, started time.Time) string {
	if commit == "" {
		commit = "unknown"
	}
	if image == "" {
		image = "unknown"
	}
	return commit + " " + image + " " + started.UTC().Format(time.RFC3339)
}

func InstallCommand(publicOrigin string) string {
	cmd := "curl -fsSL " + InstallScriptURL + " | sh"
	if publicOrigin != HostedOrigin {
		cmd += " -s -- --cp " + publicOrigin
	}
	return cmd
}

// HTML-escaped: a display name may hold quotes and angle brackets.
func providersAttr(ps []Provider) string {
	if ps == nil {
		ps = []Provider{}
	}
	b, _ := json.Marshal(ps) // a slice of two strings: cannot fail
	return html.EscapeString(string(b))
}

func (s *Server) Build() string { return s.build }

func Refusal(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusForbidden)
	_, _ = w.Write([]byte("<!doctype html><meta charset=\"utf-8\"><title>Lem</title>" +
		"<p>This address only works inside the Lem dashboard.</p>\n"))
}

// The types of every file a control plane serves, fixed here rather than taken from the
// machine's MIME tables, so that the pinned Content-Type of a release is the one every
// deployment sends. A file of another extension makes no release list (ReleaseManifest).
var contentTypes = map[string]string{
	".css":   "text/css; charset=utf-8",
	".html":  "text/html; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".png":   "image/png",
	".svg":   "image/svg+xml",
	".woff2": "font/woff2",
}

func contentType(name string) string {
	if t, ok := contentTypes[path.Ext(name)]; ok {
		return t
	}
	return "application/octet-stream"
}

// The caller has already matched the host against the Host regex.
func (s *Server) Label(w http.ResponseWriter, r *http.Request, prefix string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		Refusal(w)
		return
	}
	p := r.URL.Path
	ancestors := s.frameAncestors(r.Host)
	// Only Lem's worker, at exactly its path with no query.
	if r.Header.Get("Service-Worker") == "script" && (p != WorkerPath || r.URL.RawQuery != "" || prefix != "a") {
		Refusal(w)
		return
	}
	switch {
	case prefix == "r" && strings.HasPrefix(p, FilesPrefix):
		// Another build's files are refused, never served: a page of that build that asks for
		// one after a deploy fails to load it rather than run another build's code, and nothing
		// of the refusal is kept.
		stamp, name, _ := strings.Cut(strings.TrimPrefix(p, FilesPrefix), "/")
		if s.files == "" || stamp != s.files {
			Refusal(w)
			return
		}
		s.runtimeFile(w, r, prefix, name, true)
	case strings.HasPrefix(p, RuntimePrefix):
		s.runtimeFile(w, r, prefix, strings.TrimPrefix(p, RuntimePrefix), false)
	case prefix == "a" && p == PagePrefix+"clear":
		s.page(w, r, "clear.html", "script-src 'self'; frame-ancestors "+ancestors, false)
	case prefix == "r" && p == PagePrefix+"term":
		// blob: is for a picture the page makes of bytes it holds; no picture loads by an address.
		s.page(w, r, "term.html", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
			"font-src 'self'; img-src blob:; frame-src 'none'; worker-src 'none'; frame-ancestors "+ancestors, false)
	case prefix == "r" && p == PagePrefix+"machine":
		// Framed by the dashboard alone: a tab of its own has no list of a machine's sessions.
		s.page(w, r, "machine.html", "default-src 'none'; script-src 'self'; frame-src 'none'; worker-src 'none'; "+
			"frame-ancestors "+s.frameD, false)
	case prefix == "a" && s.o.OwnTab && (p == OpenPath || !strings.HasPrefix(p, PagePrefix) && topLevel(r)):
		s.openPage(w)
	case prefix == "a" && !strings.HasPrefix(p, PagePrefix):
		s.page(w, r, "label-start.html", "script-src 'self'; frame-src 'self'; frame-ancestors "+ancestors, true)
	case prefix == "a" && p == PagePrefix+"start":
		s.page(w, r, "label-start.html", "script-src 'self'; frame-src 'self'; frame-ancestors "+ancestors, true)
	default:
		Refusal(w)
	}
}

func (s *Server) frameAncestors(host string) string {
	if !s.o.OwnTab {
		return s.frameD
	}
	name := strings.ToLower(host)
	if i := strings.LastIndexByte(name, ':'); i >= 0 {
		name = name[:i]
	}
	// A t host is never a frame origin, whatever the label grammar comes to accept.
	if !protocol.IsOriginHost(name, s.o.Suffix) || (name[0] != 'a' && name[0] != 'r') {
		return s.frameD
	}
	port := ""
	if s.o.Port != 0 {
		port = ":" + strconv.Itoa(s.o.Port)
	}
	return s.frameD + " https://t" + name[1:] + port
}

const openPageFile = "label-open.html"

var scriptRE = regexp.MustCompile(`(?s)<script>(.*?)</script>`)

// The script is named by the hash of the bytes served: 'self' would let in whatever the app serves,
// as the page is on the app's own origin.
func openPolicy(page []byte) (string, error) {
	m := scriptRE.FindAllSubmatch(page, -1)
	if len(m) != 1 || bytes.Count(page, []byte("<script")) != 1 {
		return "", fmt.Errorf("serve: runtime: %s must hold one inline script and no other", openPageFile)
	}
	sum := sha256.Sum256(m[0][1])
	return "default-src 'none'; script-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'; frame-ancestors 'none'", nil
}

func topLevel(r *http.Request) bool {
	return r.Header.Get("Sec-Fetch-Dest") == "document" && r.Header.Get("Sec-Fetch-Mode") == "navigate"
}

// An app's address opened at top level: the same bytes whatever the path, which is neither read
// further nor written anywhere. The page's script moves the path into the fragment of the app's own
// tab, so nothing after this request carries it. Never the app, and never framed.
func (s *Server) openPage(w http.ResponseWriter) {
	b, ok := s.runtime[openPageFile]
	if !ok {
		Refusal(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", s.openCSP)
	h.Set("Origin-Agent-Cluster", "?1")
	h.Set("X-Robots-Tag", "noindex")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	_, _ = w.Write(b)
}

// No Fetch Metadata fails closed to the refusal page: the pages exist only inside the dashboard's frames.
func (s *Server) page(w http.ResponseWriter, r *http.Request, file, csp string, start bool) {
	if r.Header.Get("Sec-Fetch-Dest") != "iframe" {
		Refusal(w)
		return
	}
	b, ok := s.runtime[file]
	if !ok {
		Refusal(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", csp)
	h.Set("Origin-Agent-Cluster", "?1")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	if start {
		h.Set("Referrer-Policy", "same-origin")
	}
	_, _ = w.Write(b)
}

// A file on no list is never served, whatever is in the runtime directory.
var (
	sharedFiles = []string{"connection.js", "lem-config.js", "lem-frame.js", "lem-label.js", "lem-protocol.js",
		"lem-wire.js", "lem-wire-frame.js"}
	roleFiles = map[string]map[string]bool{
		"a": fileSet(append([]string{"label-sw.js", "runtime-common.js", "app-frame.js", "clear.js", "device-shim.js",
			"ws-shim.js"}, sharedFiles...)),
		// The row stream's reader and renderer: loaded only where term.js's developers' switch is on.
		// The agent view: loaded only where the engine offers the agent stream.
		// agent-ask.js, the question about the Claude Code plugin: only where it offers that.
		// machine.js, the page of a connection with no terminal open, and agent-sessions.js, the
		// machine's live sessions: only where the dashboard asks for them.
		// open-stream.js, what the terminal's programs want opened: only where the engine offers it.
		// markdown.js and svg.js: loaded with the first document, and picture, the viewer opens.
		// The app's typeface, for the Agent view in the app's look: the page takes fonts from its own
		// origin only.
		"r": fileSet(append([]string{"term.js", "composition.js", "dictation.js", "keybar.js", "term.css", "rows.js", "draw.js", "draw-cells.js",
			"draw-glyphs.js", "draw-gl.js", "draw-2d.js", "draw-dom.js", "draw-text.js", "draw-input.js", "term-rows.js", "edges.js",
			"agent-view.js", "agent-diff.js", "agent-panel.js", "agent-file.js", "agent-files.js", "folder.js", "saved-screen.js", "paths.js", "agent-stream.js", "agent-box.js", "agent-decide.js", "agent-names.js", "viewer.js", "markdown.js", "svg.js", "agent.css",
			"agent-ask.js", "agent-ask.css", "agent-start.js", "agent-sessions.js", "open-stream.js", "machine.js", "fonts/InstrumentSans-Regular.woff2", "fonts/InstrumentSans-SemiBold.woff2"},
			sharedFiles...)),
	}
	rVendor = []string{"vendor/xterm-6.0.0/", "vendor/addon-fit-0.11.0/", "vendor/addon-webgl-0.19.0/",
		"vendor/addon-search-0.16.0/", "vendor/addon-web-links-0.12.0/", "vendor/addon-unicode-graphemes-0.4.0/"}
)

func fileSet(names []string) map[string]bool {
	m := map[string]bool{}
	for _, n := range names {
		m[n] = true
	}
	return m
}

func allowed(prefix, name string) bool {
	if roleFiles[prefix][name] {
		return true
	}
	if prefix == "r" {
		for _, v := range rVendor {
			if strings.HasPrefix(name, v) {
				return true
			}
		}
	}
	return false
}

// immutable: at the files' path, whose bytes never change.
func (s *Server) runtimeFile(w http.ResponseWriter, r *http.Request, prefix, name string, immutable bool) {
	b, ok := s.runtime[name]
	z := s.gz[name]
	if j := s.joined[name]; immutable && j != nil {
		b, ok, z = j, true, s.joinedGz[name]
	}
	if !ok || !allowed(prefix, name) || r.URL.RawQuery != "" && name == "label-sw.js" {
		Refusal(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", contentType(name))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	if name == "label-sw.js" {
		// The worker lives under /__bitbang__/ but controls the whole label origin: its scope is /.
		h.Set("Service-Worker-Allowed", "/")
	}
	if immutable {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	// Its own validator, so a browser never keeps the other own-tab setting's files.
	etag := `"` + s.build + `"`
	if s.o.OwnTab {
		etag = `"` + s.build + `-t"`
	}
	if z != nil {
		h.Set("Vary", "Accept-Encoding")
		if takesGzip(r) {
			h.Set("Content-Encoding", "gzip")
			// Other bytes, so another validator.
			b, etag = z, strings.TrimSuffix(etag, `"`)+`-gz"`
		}
	}
	h.Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	_, _ = w.Write(b)
}

// D never serves these (/__lem/ is the API's on the public host).
const (
	TabDir      = "__lem/tab"
	TabDocument = "tab.html"
)

// The caller checked Sec-Fetch-Dest document and Sec-Fetch-Mode navigate.
func (s *Server) TabShell(w http.ResponseWriter, r *http.Request, origin, frame string) {
	if s.o.DashboardDir == "" {
		Refusal(w)
		return
	}
	b, err := os.ReadFile(filepath.Join(s.o.DashboardDir, filepath.FromSlash(TabDir), TabDocument))
	if err != nil {
		Refusal(w)
		return
	}
	b = []byte(s.splice.Replace(string(b)))
	if frame == "" {
		frame = "'none'"
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "+
		"connect-src 'self' wss://"+strings.TrimPrefix(origin, "https://")+"; frame-src "+frame+"; worker-src 'none'; "+
		"base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Permissions-Policy", dashPermissions+", clipboard-read=()")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Origin-Agent-Cluster", "?1")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Robots-Tag", "noindex")
	h.Set("X-Content-Type-Options", "nosniff")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(b)
}

// Never HTML, SVG or XML: nothing a browser could render as a document of the t origin.
func (s *Server) TabFile(w http.ResponseWriter, r *http.Request, name string) {
	clean := path.Clean("/" + name)
	if s.o.DashboardDir == "" || clean == "/" || clean == "/"+TabDocument || strings.Contains(clean, "..") ||
		path.Ext(clean) == "" || tabDocumentExt[strings.ToLower(path.Ext(clean))] {
		Refusal(w)
		return
	}
	file := filepath.Join(s.o.DashboardDir, filepath.FromSlash(TabDir), filepath.FromSlash(clean))
	fi, err := os.Stat(file)
	if err != nil || fi.IsDir() {
		Refusal(w)
		return
	}
	b, err := os.ReadFile(file)
	if err != nil {
		Refusal(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", contentType(clean))
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "", fi.ModTime(), bytes.NewReader(b))
}

var tabDocumentExt = map[string]bool{".html": true, ".htm": true, ".xhtml": true, ".shtml": true, ".svg": true,
	".svgz": true, ".xml": true, ".xsl": true, ".xslt": true, ".mht": true, ".mhtml": true, ".pdf": true}

const dashPermissions = "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()"

func (s *Server) DashboardHeaders(h http.Header) {
	h.Set("Content-Security-Policy", s.dashCSP)
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Permissions-Policy", dashPermissions)
}

func (s *Server) Dashboard(w http.ResponseWriter, r *http.Request) {
	s.DashboardHeaders(w.Header())
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.o.DashboardDir == "" {
		http.Error(w, "the dashboard is not installed on this control plane", http.StatusServiceUnavailable)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	file := filepath.Join(s.o.DashboardDir, filepath.FromSlash(clean))
	fi, err := os.Stat(file)
	if err != nil || fi.IsDir() {
		// No file is ever under /workspaces/: whatever follows is an ID, which the dashboard judges.
		if path.Ext(clean) != "" && !strings.HasPrefix(clean, "/workspaces/") {
			http.NotFound(w, r)
			return
		}
		file, clean = filepath.Join(s.o.DashboardDir, "index.html"), "/index.html"
	}
	if fi, err = os.Stat(file); err != nil {
		http.NotFound(w, r)
		return
	}
	b, err := os.ReadFile(file)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if clean == "/index.html" {
		b = []byte(s.splice.Replace(string(b)))
	}
	h := w.Header()
	h.Set("Content-Type", contentType(clean))
	if strings.HasPrefix(clean, "/assets/") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
		if z := s.asset(clean, fi.ModTime(), b); z != nil {
			h.Set("Vary", "Accept-Encoding")
			if takesGzip(r) {
				h.Set("Content-Encoding", "gzip")
				b = z
			}
		}
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	http.ServeContent(w, r, "", fi.ModTime(), bytes.NewReader(b))
}

// InvitationPrefix is where an invitation's link points: /i/<share id>#<token>.
const InvitationPrefix = "/i/"

const previewDescription = "Your terminals and apps, from any browser."

// The built page names the bundled icon by its hashed path.
var touchIcon = regexp.MustCompile(`<link\s[^>]*rel="apple-touch-icon"[^>]*\shref="(/assets/[A-Za-z0-9._-]+\.png)"`)

// Invitation serves the dashboard's page with what a message app shows of a
// pasted link: they run no scripts, so it is in the HTML. sentence is "" for
// the generic page, which every link that names no live invitation gets alike.
// The sentence holds a person's display name and a name they chose: escaped
// here for the text and the attributes alike.
func (s *Server) Invitation(w http.ResponseWriter, r *http.Request, sentence string) {
	s.DashboardHeaders(w.Header())
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.o.DashboardDir == "" {
		http.Error(w, "the dashboard is not installed on this control plane", http.StatusServiceUnavailable)
		return
	}
	b, err := os.ReadFile(filepath.Join(s.o.DashboardDir, "index.html"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	page := s.splice.Replace(string(b))
	title := "Lem"
	if sentence != "" {
		title = sentence
	}
	t := html.EscapeString(title)
	head := "<title>" + t + "</title>\n" +
		`    <meta property="og:title" content="` + t + `" />` + "\n" +
		`    <meta property="og:description" content="` + previewDescription + `" />` + "\n" +
		`    <meta property="og:site_name" content="Lem" />` + "\n" +
		`    <meta property="og:type" content="website" />` + "\n"
	if m := touchIcon.FindStringSubmatch(page); m != nil {
		head += `    <meta property="og:image" content="` + html.EscapeString(s.o.PublicOrigin+m[1]) + `" />` + "\n"
	}
	head += `    <meta name="twitter:card" content="summary" />` + "\n" +
		`    <meta name="robots" content="noindex" />`
	if i := strings.Index(page, "<title>Lem</title>"); i >= 0 {
		page = page[:i] + head + page[i+len("<title>Lem</title>"):]
	} else {
		page = strings.Replace(page, "</head>", head+"\n</head>", 1)
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	// The page names a person for as long as the invitation lasts: no cache keeps it, and
	// the path, which names the share, goes nowhere in a Referer.
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Robots-Tag", "noindex")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(page))
}
