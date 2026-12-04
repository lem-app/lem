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

package adminweb

import (
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// ui serves the admin build (web/dashboard's dist-admin, ADR-0012 §4):
// files under /admin/, and admin.html for any path without an extension
// (the pages' routes). The build is its own directory, so the public
// dashboard handler can never serve it.
type ui struct {
	dir string
}

// noUI is the page served when no build is configured or installed.
const noUI = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Lem admin</title>
<p>The admin dashboard's pages are not installed (admin.ui_dir). Its API is served under /admin/api/v1/.</p></html>
`

func newUI(dir string) (*ui, error) {
	if dir == "" {
		return &ui{}, nil
	}
	if !filepath.IsAbs(dir) {
		return nil, fmt.Errorf("adminweb: ui dir %q is not absolute", dir)
	}
	return &ui{dir: dir}, nil
}

func (u *ui) serve(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(path.Clean(r.URL.Path), "/admin")
	rel = strings.TrimPrefix(rel, "/")
	if u.dir == "" {
		u.page(w, r, "")
		return
	}
	if rel == "" || path.Ext(rel) == "" {
		u.page(w, r, filepath.Join(u.dir, "admin.html"))
		return
	}
	// Only regular files under dir; no listing, no dotfiles.
	for _, part := range strings.Split(rel, "/") {
		if part == "" || strings.HasPrefix(part, ".") {
			apiError(w, http.StatusNotFound, "not_found")
			return
		}
	}
	p := filepath.Join(u.dir, filepath.FromSlash(rel))
	st, err := os.Stat(p)
	if err != nil || !st.Mode().IsRegular() {
		apiError(w, http.StatusNotFound, "not_found")
		return
	}
	if strings.HasPrefix(rel, "assets/") {
		// Hashed names: a new build has new names.
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	http.ServeFile(w, r, p)
}

func (u *ui) page(w http.ResponseWriter, r *http.Request, file string) {
	w.Header().Set("Cache-Control", "no-store")
	if file != "" {
		if b, err := os.ReadFile(file); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(b)
			return
		}
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(noUI))
}
