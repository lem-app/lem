// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"html/template"
	"log/slog"
	"net/http"
	"net/url"
	"strings"

	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A page a person lands on when a sign-in, step-up or connect ends anywhere but the dashboard.
// The server picks every word from the outcome; the only variable text is a provider's
// configured display name, escaped by the template.
type Page struct {
	Status    int
	Title     string
	Body      []string
	Primary   Action
	Secondary Action
}

type Action struct{ Label, Href string }

// The sign-in page's look without its font: the policy below loads nothing, so the system face.
const pageCSS = `*,::before,::after{box-sizing:border-box}` +
	`html{-webkit-text-size-adjust:100%;text-size-adjust:100%}` +
	`body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;` +
	`padding:40px 16px;background:#fcfbf7;color:#0c0c0c;` +
	`font:400 15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;` +
	`-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}` +
	`main{width:100%;max-width:400px;display:flex;flex-direction:column;align-items:center;gap:24px}` +
	`.logo{display:block;height:28px;width:auto}` +
	`.card{width:100%;background:#fff;border:1px solid #e4dfd4;border-radius:12px;` +
	`box-shadow:0 1px 2px rgba(12,12,12,.04);padding:28px;text-align:center}` +
	`h1{margin:0;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.01em;text-wrap:balance}` +
	`p{margin:8px 0 0;font-size:14px;line-height:1.55;color:#606060;text-wrap:pretty}` +
	`.actions{margin-top:24px;display:flex;flex-direction:column;gap:6px}` +
	`.actions a{display:flex;align-items:center;justify-content:center;border-radius:8px;font-weight:500;` +
	`text-decoration:none;transition:background-color .15s}` +
	`.primary{height:44px;padding:0 24px;background:#0c0c0c;color:#fcfbf7;font-size:15px}` +
	`.primary:hover{background:#2a2826}` +
	`.secondary{height:36px;padding:0 16px;color:#474543;font-size:14px}` +
	`.secondary:hover{background:#eae8e2;color:#0c0c0c}` +
	`a:focus-visible{outline:2px solid #ff4900;outline-offset:2px}` +
	`@media (max-width:359px){.card{padding:24px 20px}}` +
	`@media (prefers-reduced-motion:reduce){.actions a{transition:none}}`

// The one stylesheet above, by its hash: the page can apply it and no other style, script,
// image, font or request.
var pageCSP = "default-src 'none'; style-src 'sha256-" + cssHash() + "'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"

func cssHash() string {
	h := sha256.Sum256([]byte(pageCSS))
	return base64.StdEncoding.EncodeToString(h[:])
}

// PageCSP is the policy every page here carries, for the server's tests.
func PageCSP() string { return pageCSP }

const logoSVG = `<svg class="logo" viewBox="0 0 1984 832" role="img" aria-label="Lem" fill="#0c0c0c">` +
	`<polygon points="0 832 512 832 512 320 256 320 256 0 0 0 0 832"/>` +
	`<polygon points="1088 832 1088 576 832 576 832 512 1088 512 1088 320 832 320 832 256 1088 256 1088 0 576 0 576 832 1088 832"/>` +
	`<polygon points="1152 832 1408 832 1408 256 1472 256 1472 832 1664 832 1664 256 1728 256 1728 832 1984 832 1984 0 1152 0 1152 832"/>` +
	`</svg>`

var pageTemplate = template.Must(template.New("page").Parse(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Title}} · Lem</title>
<style>{{.CSS}}</style>
<main>
{{.Logo}}
<section class="card">
<h1>{{.Title}}</h1>
{{range .Body}}<p>{{.}}</p>
{{end}}<div class="actions">
<a class="primary" href="{{.Primary.Href}}">{{.Primary.Label}}</a>
{{with .Secondary.Label}}<a class="secondary" href="{{$.Secondary.Href}}">{{.}}</a>
{{end}}</div>
</section>
</main>
`))

// WritePage sends p as the whole response, under the policy above.
func WritePage(w http.ResponseWriter, p Page) {
	var b bytes.Buffer
	err := pageTemplate.Execute(&b, struct {
		Page
		CSS  template.CSS
		Logo template.HTML
	}{p, template.CSS(pageCSS), template.HTML(logoSVG)})
	if err != nil {
		slog.Error("cp: page", "err", err)
		httpx.Problem(w, "internal")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", pageCSP)
	w.WriteHeader(p.Status)
	_, _ = w.Write(b.Bytes())
}

// Navigation says whether a person's browser asked for a page, as opposed to a script asking
// for an answer. Without Fetch Metadata, by whether HTML is acceptable.
func Navigation(r *http.Request) bool {
	if m := r.Header.Get("Sec-Fetch-Mode"); m != "" {
		return m == "navigate"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// ProblemOr answers a navigation with p, at the status the problem code has, and anything
// else with the problem document as before.
func ProblemOr(w http.ResponseWriter, r *http.Request, code string, p Page) {
	if !Navigation(r) {
		httpx.Problem(w, code)
		return
	}
	pr, err := wire.NewProblem(code)
	if err != nil {
		httpx.Problem(w, code)
		return
	}
	p.Status = pr.Status
	WritePage(w, p)
}

func internalOr(w http.ResponseWriter, r *http.Request, err error, p Page) {
	if !Navigation(r) {
		httpx.Internal(w, r, err)
		return
	}
	slog.Error("cp: internal error", "method", r.Method, "path", r.URL.Path, "err", err)
	ProblemOr(w, r, "internal", p)
}

// Where each kind of attempt goes back to.
type flow int

const (
	flowSignIn flow = iota
	flowStepUp
	flowLink
)

var (
	toSignIn   = Action{"Back to sign in", "/"}
	toLem      = Action{"Back to Lem", "/"}
	toSettings = Action{"Back to Settings", "/settings"}
)

func retry(slug string) Action {
	if slug == "" {
		return Action{"Try again", "/"}
	}
	return Action{"Try again", "/auth/login?" + url.Values{"issuer": {slug}}.Encode()}
}

// The provider as people know it; a slug the configuration does not have names nothing.
func (s *Service) pageProvider(slug string) (name, known string) {
	if iss, ok := s.cfg.Issuer(slug); ok {
		return iss.DisplayName, iss.Slug
	}
	return "the provider", ""
}

func unavailablePage(f flow, name, slug string) Page {
	p := Page{Title: name + " isn’t responding", Body: []string{"Lem couldn’t reach " + name +
		", so nothing was changed. Try again in a minute."}}
	switch f {
	case flowLink:
		p.Primary = toSettings
	case flowStepUp:
		p.Primary = toLem
	default:
		p.Primary, p.Secondary = retry(slug), toSignIn
	}
	return p
}

var stepUpFailedPage = Page{Title: "Couldn’t confirm it’s you", Body: []string{
	"The confirmation didn’t finish, so nothing was changed. Go back and try again."}, Primary: toLem}

func linkFailedPage(name string) Page {
	return Page{Title: name + " not connected", Body: []string{
		"Connecting didn’t finish, so nothing was connected. Start again from Settings."}, Primary: toSettings}
}

func rateLimitedPage() Page {
	return Page{Title: "Too many sign-in attempts", Body: []string{
		"This network started more sign-ins than Lem allows at once. Wait a few minutes, then try again."},
		Primary: toSignIn}
}

// The page for an ended attempt: reason is its audit reason, providerError what the provider
// said, both already checked against the attempt's state.
func callbackPage(f flow, name, slug, reason, providerError string) Page {
	cancelled := reason == "provider_error" && providerError == "access_denied"
	down := reason == "provider_error" && (providerError == "temporarily_unavailable" || providerError == "server_error")
	if down {
		return unavailablePage(f, name, slug)
	}
	switch f {
	case flowLink:
		if cancelled {
			return Page{Title: "Connecting cancelled", Body: []string{
				"You cancelled at " + name + ", so nothing was connected."}, Primary: toSettings}
		}
		return linkFailedPage(name)
	case flowStepUp:
		switch {
		case cancelled:
			return Page{Title: "Confirmation cancelled", Body: []string{
				"You cancelled at " + name + ". Nothing was changed."}, Primary: toLem}
		case reason == "identity_mismatch":
			return Page{Title: "That’s a different " + name + " account", Body: []string{
				"To confirm it’s you, use the " + name + " account you sign in to Lem with. Nothing was changed."},
				Primary: toLem}
		}
		return stepUpFailedPage
	}
	switch {
	case cancelled:
		return Page{Title: "Sign-in cancelled", Body: []string{
			"You cancelled at " + name + ", so you weren’t signed in."}, Primary: toSignIn}
	// No attempt of this browser's: any site can link here, so nothing on the page starts one.
	case reason == "preauth.missing" || reason == "preauth.unknown":
		return Page{Title: "This sign-in expired", Body: []string{
			"Each sign-in works once and only for a few minutes. Nothing was created or changed."},
			Primary: toSignIn}
	// The state is checked only once this browser's own attempt cookie matched a live attempt,
	// so this attempt was the person's own: starting another is what they were doing.
	case reason == "state":
		return Page{Title: "This sign-in expired", Body: []string{
			"Each sign-in works once and only for a few minutes. Nothing was created or changed."},
			Primary: retry(slug), Secondary: toSignIn}
	}
	return Page{Title: "Couldn’t sign you in", Body: []string{
		"The sign-in with " + name + " didn’t finish, so nothing was created or changed."},
		Primary: retry(slug), Secondary: toSignIn}
}

// Says no more than the person proved: that the address they verified at this provider is
// already verified on a Lem account. Neither that account nor its provider is named, so the page
// is the same whichever way that account signs in.
func accountExists(w http.ResponseWriter, provider string) {
	WritePage(w, Page{Status: http.StatusConflict, Title: "You already have a Lem account", Body: []string{
		"The email address on this " + provider + " account already belongs to a Lem account that signs in another way. " +
			"Nothing was created.",
		"Sign in the way you did before, then connect " + provider + " in Settings."}, Primary: toSignIn})
}

// Nothing of the provider's answer.
func noAccess(w http.ResponseWriter, provider string, disabled bool) {
	p := Page{Status: http.StatusForbidden, Title: "No access yet", Body: []string{
		"This Lem admits only accounts its operator has allowed, and the " + provider +
			" account you used isn’t one of them. Nothing was created.",
		"If you expected access, ask whoever runs this Lem to allow your account."}, Primary: toSignIn}
	if disabled {
		p.Title, p.Body = "No access", []string{
			"The " + provider + " account you used no longer has access to this Lem.",
			"If you think that’s a mistake, ask whoever runs it."}
	}
	WritePage(w, p)
}

func linkRefused(w http.ResponseWriter, title, body string) {
	WritePage(w, Page{Status: http.StatusConflict, Title: title, Body: []string{body}, Primary: toSettings})
}
