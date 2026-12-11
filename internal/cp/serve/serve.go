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

// Package serve serves the browser's code (ADR-0003 §4, §8.4, §9): the
// dashboard's static build at the control-plane origin (D), and the
// resource-frame runtime on label hosts, a<core> for apps and r<core> for
// terminals, under the configured suffix. Each role gets ADR-0003 §9.2's
// headers. A top-level navigation to a label host, an unknown label path
// and a worker script anywhere but the one worker path get the refusal page.
//
// The runtime files are read once at start. The ones that carry the
// placeholders __BB_BUILD__, __LEM_PUBLIC_ORIGIN__, __LEM_ORIGIN_SUFFIX__
// and __LEM_ORIGIN_PORT__ (lem-config.js, the entry pages) get the build
// stamp and the configured values spliced in: the runtime never derives
// them from location. The dashboard's index.html gets the same values (its
// meta tags), so that D and the frames agree on the build,
// __LEM_PROVIDERS__, the sign-in choices (ADR-0007 §3.1), and
// __LEM_INSTALL__, the command that adds a machine (InstallCommand), and
// __LEM_SITE__, the landing site on the hosted service only (Site), and
// __LEM_STAGING__, what a staging deployment runs (StagingMeta), empty
// everywhere else.
package serve

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// Reserved path prefixes on label hosts: always answered here, never by
// an app (ADR-0003 App. B).
const (
	PagePrefix    = "/__bb/"
	RuntimePrefix = "/__bitbang__/"
	WorkerPath    = RuntimePrefix + "label-sw.js"
)

// Options configure the server.
type Options struct {
	PublicOrigin string // D
	Suffix       string // origin_suffix
	Port         int    // origin port, 0 for the default
	DashboardDir string // the dashboard build; "" = none
	RuntimeDir   string // the runtime (internal/control/web); "" = none
	// Providers are the sign-in choices, in order, spliced into the
	// dashboard's index.html (ADR-0007 §3.1: no endpoint serves them).
	Providers []Provider
	// OwnTab is the own-tab deployment switch (ADR-0014): when set, a
	// resource frame also admits its own tab shell, t<own core>, as its
	// parent (spliced as __LEM_OWN_TAB__ "on"), and frame-ancestors on
	// /__bb/start, /__bb/clear and /__bb/term name it. Unset, what is served
	// is what it was before own tabs. The server sets it from config.OwnTabs().
	OwnTab bool
	// Staging is index.html's lem-staging value (StagingMeta): "" except on
	// a staging deployment.
	Staging string
}

// Provider is one sign-in choice: its issuer slug and display name.
type Provider struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
}

// Server serves both.
type Server struct {
	o       Options
	build   string
	runtime map[string][]byte // path below the runtime dir → spliced content
	dashCSP string
	frameD  string // the dashboard origin, as frame-ancestors names it
	splice  *strings.Replacer
}

var runtimeExt = map[string]bool{".js": true, ".css": true, ".html": true, ".png": true, ".svg": true, ".woff2": true}

// New reads the runtime and checks the dashboard directory.
func New(o Options) (*Server, error) {
	s := &Server{o: o, runtime: map[string][]byte{}, frameD: o.PublicOrigin}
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

func (s *Server) loadRuntime() error {
	h := sha256.New()
	var names []string
	files := map[string][]byte{}
	err := filepath.WalkDir(s.o.RuntimeDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(s.o.RuntimeDir, p)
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
		return fmt.Errorf("serve: runtime: %w", err)
	}
	sort.Strings(names)
	for _, n := range names {
		fmt.Fprintf(h, "%s\x00%d\x00", n, len(files[n]))
		h.Write(files[n])
	}
	s.build = hex.EncodeToString(h.Sum(nil))[:12]
	s.splice = s.replacer()
	for n, b := range files {
		if ext := path.Ext(n); ext == ".js" || ext == ".html" {
			b = []byte(s.splice.Replace(string(b)))
		}
		s.runtime[n] = b
	}
	return nil
}

// replacer splices the build stamp and the configuration. Every value is
// validated configuration (an https origin, an LDH suffix, a port number,
// hex), so none needs escaping in HTML or a JS string.
func (s *Server) replacer() *strings.Replacer {
	port := ""
	if s.o.Port != 0 {
		port = strconv.Itoa(s.o.Port)
	}
	ownTab := ""
	if s.o.OwnTab {
		ownTab = "on"
	}
	return strings.NewReplacer("__BB_BUILD__", s.build, "__LEM_PUBLIC_ORIGIN__", s.o.PublicOrigin,
		"__LEM_ORIGIN_SUFFIX__", s.o.Suffix, "__LEM_ORIGIN_PORT__", port, "__LEM_OWN_TAB__", ownTab,
		"__LEM_PROVIDERS__", providersAttr(s.o.Providers),
		"__LEM_INSTALL__", html.EscapeString(InstallCommand(s.o.PublicOrigin)),
		"__LEM_SITE__", Site(s.o.PublicOrigin), "__LEM_STAGING__", html.EscapeString(s.o.Staging))
}

// InstallScriptURL is where Lem's signed bootstrap is published (install.sh's
// own header gives the same URL).
const InstallScriptURL = "https://lem.gg/install.sh"

// HostedOrigin is the control plane the installer enrols a machine to when
// it is given no --cp (the engine's enroll.DefaultCPOrigin).
const HostedOrigin = "https://app.lem.gg"

// HostedSite is the hosted service's landing site, whose Terms and Privacy
// Policy apply to signing in to HostedOrigin.
const HostedSite = "https://lem.gg"

// Site is the landing site the sign-in page links to (its logo, the Terms
// and the Privacy Policy): HostedSite on the hosted service, and none on a
// self-hosted control plane, where lem.gg's terms do not apply. It is
// spliced into index.html (__LEM_SITE__), so the dashboard build names no
// origin but its own.
func Site(publicOrigin string) string {
	if publicOrigin == HostedOrigin {
		return HostedSite
	}
	return ""
}

// StagingMeta is index.html's lem-staging value on a staging deployment
// (docs/operations/staging.md): the commit of main it runs, the image's
// registry digest (each "unknown" when not known) and when this process
// started, in UTC, space-separated. The dashboard shows "Staging" when it is
// set, and lem-promote reads it to see what staging has run, and since when.
// Nothing in it is secret: the commit is public source, the image a public
// one built from it.
func StagingMeta(commit, image string, started time.Time) string {
	if commit == "" {
		commit = "unknown"
	}
	if image == "" {
		image = "unknown"
	}
	return commit + " " + image + " " + started.UTC().Format(time.RFC3339)
}

// InstallCommand is the command the dashboard shows for adding a machine to
// this control plane: the bootstrap, with --cp unless this is the hosted
// service. It is spliced into index.html (__LEM_INSTALL__), so the dashboard
// build names no origin but its own.
func InstallCommand(publicOrigin string) string {
	cmd := "curl -fsSL " + InstallScriptURL + " | sh"
	if publicOrigin != HostedOrigin {
		cmd += " -s -- --cp " + publicOrigin
	}
	return cmd
}

// providersAttr is the provider list as an HTML attribute value: JSON, then
// HTML-escaped, since a display name is any printable ASCII (a quote or an
// angle bracket included). It is meant for index.html's meta tag only.
func providersAttr(ps []Provider) string {
	if ps == nil {
		ps = []Provider{}
	}
	b, _ := json.Marshal(ps) // a slice of two strings: cannot fail
	return html.EscapeString(string(b))
}

// Build is the runtime's build stamp.
func (s *Server) Build() string { return s.build }

// Refusal is the static page for anything a label host does not serve:
// top-level navigations, unknown paths, foreign hosts. It runs no script
// and cannot be framed.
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

func contentType(name string) string {
	if t := mime.TypeByExtension(path.Ext(name)); t != "" {
		return t
	}
	return "application/octet-stream"
}

// Label serves a label host. prefix is "a" or "r" (the host's first
// character, already matched against the Host regex by the caller).
func (s *Server) Label(w http.ResponseWriter, r *http.Request, prefix string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		Refusal(w)
		return
	}
	p := r.URL.Path
	ancestors := s.frameAncestors(r.Host)
	// Only Lem's worker, at exactly its path with no query (ADR-0003 §6.5).
	if r.Header.Get("Service-Worker") == "script" && (p != WorkerPath || r.URL.RawQuery != "" || prefix != "a") {
		Refusal(w)
		return
	}
	switch {
	case strings.HasPrefix(p, RuntimePrefix):
		s.runtimeFile(w, r, prefix, strings.TrimPrefix(p, RuntimePrefix))
	case prefix == "a" && p == PagePrefix+"clear":
		s.page(w, r, "clear.html", "script-src 'self'; frame-ancestors "+ancestors, false)
	case prefix == "r" && p == PagePrefix+"term":
		s.page(w, r, "term.html", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
			"font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors "+ancestors, false)
	case prefix == "a" && !strings.HasPrefix(p, PagePrefix):
		// /__bb/start, and any app path a frame reaches before the worker
		// controls the origin: the connection frame's start page.
		s.page(w, r, "label-start.html", "script-src 'self'; frame-src 'self'; frame-ancestors "+ancestors, true)
	case prefix == "a" && p == PagePrefix+"start":
		s.page(w, r, "label-start.html", "script-src 'self'; frame-src 'self'; frame-ancestors "+ancestors, true)
	default:
		Refusal(w)
	}
}

// frameAncestors is what frame-ancestors names on a label host's entry
// pages: the dashboard and, with own tabs on (ADR-0014 §3.2), exactly this
// host's own tab shell, https://t<own core>.<suffix>[:port], its first
// letter swapped to t. A host that is not an a or r label under the suffix
// gets the dashboard alone.
func (s *Server) frameAncestors(host string) string {
	if !s.o.OwnTab {
		return s.frameD
	}
	name := strings.ToLower(host)
	if i := strings.LastIndexByte(name, ':'); i >= 0 {
		name = name[:i]
	}
	// a or r only, said here too: a t host is never a frame origin, whatever
	// the label grammar comes to accept (ADR-0014 §12).
	if !protocol.IsOriginHost(name, s.o.Suffix) || (name[0] != 'a' && name[0] != 'r') {
		return s.frameD
	}
	port := ""
	if s.o.Port != 0 {
		port = ":" + strconv.Itoa(s.o.Port)
	}
	return s.frameD + " https://t" + name[1:] + port
}

// page serves an entry document. A top-level navigation (or a request with
// no Fetch Metadata, failing closed) gets the refusal page (§6.1): the
// pages exist only inside the dashboard's frames.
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

// The runtime files each role loads (ADR-0003 §8.4: an r host serves its
// page and the terminal's assets only; review control-live 1, N1). Each
// list is the closure of its pages' scripts, styles and module imports;
// a file on no list is never served, whatever is in the runtime directory.
var (
	sharedFiles = []string{"connection.js", "lem-config.js", "lem-frame.js", "lem-label.js", "lem-protocol.js",
		"lem-wire.js", "lem-wire-frame.js"}
	roleFiles = map[string]map[string]bool{
		"a": fileSet(append([]string{"label-sw.js", "runtime-common.js", "app-frame.js", "clear.js", "device-shim.js",
			"ws-shim.js"}, sharedFiles...)),
		"r": fileSet(append([]string{"term.js", "keybar.js", "term.css"}, sharedFiles...)),
	}
	// rVendor is the terminal's third-party code, served under vendor/ to r
	// hosts only.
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

// allowed reports whether a role serves a runtime file.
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

// runtimeFile serves one runtime file to the role allowed to load it.
func (s *Server) runtimeFile(w http.ResponseWriter, r *http.Request, prefix, name string) {
	b, ok := s.runtime[name]
	if !ok || !allowed(prefix, name) || r.URL.RawQuery != "" && name == "label-sw.js" {
		Refusal(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", contentType(name))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	if name == "label-sw.js" {
		// The worker lives under /__bitbang__/ but controls the whole
		// label origin: its scope is / (ADR-0003 §6.5).
		h.Set("Service-Worker-Allowed", "/")
	}
	h.Set("Cache-Control", "no-cache") // build-stamped content under fixed names
	// The own-tab switch changes what is spliced (ADR-0014): its own
	// validator, so a browser never keeps the other setting's files.
	etag := `"` + s.build + `"`
	if s.o.OwnTab {
		etag = `"` + s.build + `-t"`
	}
	h.Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	_, _ = w.Write(b)
}

// TabDir is where the tab shell's build is in the dashboard's (ADR-0014
// §3.3): its document, TabDocument, and the files it loads, served on t
// hosts only, under the same path. The control plane serves nothing else
// of the dashboard there, and D never serves these (/__lem/ is the API's
// on the public host).
const (
	TabDir      = "__lem/tab"
	TabDocument = "tab.html"
)

// TabShell serves the tab shell's document (ADR-0014 §3.3) to a top-level
// navigation of a t host: origin is the host's own origin and frame the
// one a or r origin it may frame ("" frames nothing, 'none'). The caller
// checked Sec-Fetch-Dest document and Sec-Fetch-Mode navigate. It is
// spliced as the dashboard's index.html is.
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

// TabFile serves one file of the tab shell's build (name below TabDir) to
// a t host: never its document, which only TabShell serves, nothing
// outside TabDir, and nothing a browser could render as a document of the
// t origin (HTML, SVG, XML); each answer carries a CSP that runs nothing
// and lets nothing frame it besides. Anything else gets the refusal page.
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

// tabDocumentExt are the extensions TabFile never serves: what a browser
// renders as a document.
var tabDocumentExt = map[string]bool{".html": true, ".htm": true, ".xhtml": true, ".shtml": true, ".svg": true,
	".svgz": true, ".xml": true, ".xsl": true, ".xslt": true, ".mht": true, ".mhtml": true, ".pdf": true}

// dashPermissions is D's Permissions-Policy (ADR-0003 §9.2); the tab shell
// adds clipboard-read=() (ADR-0014 §3.3).
const dashPermissions = "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()"

// DashboardHeaders sets ADR-0003 §9.2's headers for D.
func (s *Server) DashboardHeaders(h http.Header) {
	h.Set("Content-Security-Policy", s.dashCSP)
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Permissions-Policy", dashPermissions)
}

// Dashboard serves the dashboard build: hashed assets immutable, every
// other file and the entry document no-cache, and the entry document for
// any path without an extension (client-side routes such as /enroll).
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
		if path.Ext(clean) != "" {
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
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	http.ServeContent(w, r, "", fi.ModTime(), bytes.NewReader(b))
}
