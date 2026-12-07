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

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// The shape of deploy/aws/route53-acme-policy.json, rendered for lem.test
// (the bundle test checks the real file against lego; this checks the
// evaluator the fake applies to it).
const testPolicy = `{
  "Version": "2012-10-17",
  "Statement": [
    {"Sid": "AcmeChallengeTxtOnly", "Effect": "Allow", "Action": "route53:ChangeResourceRecordSets",
     "Resource": "arn:aws:route53:::hostedzone/ZTEST",
     "Condition": {"ForAllValues:StringEquals": {
       "route53:ChangeResourceRecordSetsNormalizedRecordNames": ["_acme-challenge.app.lem.test", "_acme-challenge.u.lem.test"],
       "route53:ChangeResourceRecordSetsRecordTypes": ["TXT"],
       "route53:ChangeResourceRecordSetsActions": ["UPSERT", "DELETE"]},
       "IpAddress": {"aws:SourceIp": "127.0.0.1/32"}}},
    {"Sid": "ReadZone", "Effect": "Allow", "Action": "route53:ListResourceRecordSets", "Resource": "arn:aws:route53:::hostedzone/ZTEST",
     "Condition": {"IpAddress": {"aws:SourceIp": "127.0.0.1/32"}}},
    {"Sid": "ChangeStatus", "Effect": "Allow", "Action": "route53:GetChange", "Resource": "arn:aws:route53:::change/*",
     "Condition": {"IpAddress": {"aws:SourceIp": "127.0.0.1/32"}}}
  ]
}`

func newAPI(t *testing.T) (*API, *httptest.Server) {
	t.Helper()
	p, err := LoadPolicy([]byte(testPolicy))
	if err != nil {
		t.Fatal(err)
	}
	z := NewZone("ZTEST", "lem.test", map[string]string{"app.lem.test": "192.0.2.20", "*.u.lem.test": "192.0.2.20"})
	a := &API{Zone: z, Policy: p, AccessKey: "AKIATEST"}
	srv := httptest.NewServer(a)
	t.Cleanup(srv.Close)
	return a, srv
}

const auth = "AWS4-HMAC-SHA256 Credential=AKIATEST/20261129/us-east-1/route53/aws4_request, SignedHeaders=host, Signature=00"

func change(t *testing.T, srv *httptest.Server, key, action, name, typ string) int {
	t.Helper()
	body := `<?xml version="1.0" encoding="UTF-8"?><ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/">` +
		`<ChangeBatch><Changes><Change><Action>` + action + `</Action><ResourceRecordSet><Name>` + name + `</Name><Type>` + typ +
		`</Type><TTL>10</TTL><ResourceRecords><ResourceRecord><Value>"tok"</Value></ResourceRecord></ResourceRecords></ResourceRecordSet>` +
		`</Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/2013-04-01/hostedzone/ZTEST/rrset/", strings.NewReader(body))
	req.Header.Set("Authorization", strings.Replace(auth, "AKIATEST", key, 1))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode
}

func TestPolicyAllowsOnlyChallengeTXT(t *testing.T) {
	a, srv := newAPI(t)
	for _, c := range []struct {
		key, action, name, typ string
		want                   int
	}{
		{"AKIATEST", "UPSERT", "_acme-challenge.app.lem.test.", "TXT", 200},
		{"AKIATEST", "UPSERT", "_ACME-challenge.U.lem.test", "TXT", 200}, // normalised
		{"AKIATEST", "DELETE", "_acme-challenge.u.lem.test.", "TXT", 200},
		{"AKIATEST", "UPSERT", "app.lem.test.", "A", 403},
		{"AKIATEST", "UPSERT", "_acme-challenge.app.lem.test.", "A", 403},
		{"AKIATEST", "UPSERT", "app.lem.test.", "CAA", 403},
		{"AKIATEST", "CREATE", "_acme-challenge.app.lem.test.", "TXT", 403},
		{"AKIATEST", "UPSERT", "_acme-challenge.turn.lem.test.", "TXT", 403},
		{"AKIATEST", "UPSERT", "*.u.lem.test.", "TXT", 403},
		{"AKIAOTHER", "UPSERT", "_acme-challenge.app.lem.test.", "TXT", 403},
	} {
		if got := change(t, srv, c.key, c.action, c.name, c.typ); got != c.want {
			t.Errorf("SECURE: %s %s %s %s: %d, want %d", c.key, c.action, c.name, c.typ, got, c.want)
		}
	}
	if v := a.Zone.TXT("_acme-challenge.app.lem.test"); len(v) != 1 {
		t.Fatalf("TXT %v", v)
	}
	if v := a.Zone.TXT("_acme-challenge.u.lem.test"); len(v) != 0 {
		t.Fatalf("deleted TXT still there: %v", v)
	}
}

// aws:SourceIp: the key works from the CP's address only, and the zone
// lookup and other zones' changes are not allowed at all.
func TestPolicySourceIPAndScope(t *testing.T) {
	p, err := LoadPolicy([]byte(testPolicy))
	if err != nil {
		t.Fatal(err)
	}
	ok := map[string][]string{
		"route53:ChangeResourceRecordSetsNormalizedRecordNames": {"_acme-challenge.app.lem.test"},
		"route53:ChangeResourceRecordSetsRecordTypes":           {"TXT"},
		"route53:ChangeResourceRecordSetsActions":               {"UPSERT"},
	}
	with := func(ip string) map[string][]string {
		c := map[string][]string{"aws:SourceIp": {ip}}
		for k, v := range ok {
			c[k] = v
		}
		return c
	}
	zone := "arn:aws:route53:::hostedzone/ZTEST"
	for _, c := range []struct {
		req  Request
		want bool
	}{
		{Request{"route53:ChangeResourceRecordSets", zone, with("127.0.0.1")}, true},
		{Request{"route53:ChangeResourceRecordSets", zone, with("192.0.2.7")}, false},
		{Request{"route53:ChangeResourceRecordSets", zone, ok}, false}, // no source address
		{Request{"route53:GetChange", "arn:aws:route53:::change/C1", map[string][]string{"aws:SourceIp": {"127.0.0.1"}}}, true},
		{Request{"route53:GetChange", "arn:aws:route53:::change/C1", map[string][]string{"aws:SourceIp": {"192.0.2.7"}}}, false},
		{Request{"route53:ListHostedZonesByName", "*", map[string][]string{"aws:SourceIp": {"127.0.0.1"}}}, false},
		{Request{"route53:ChangeResourceRecordSets", "arn:aws:route53:::hostedzone/ZOTHER", with("127.0.0.1")}, false},
	} {
		if d := p.Evaluate(c.req); d.Allowed != c.want {
			t.Errorf("SECURE: %s %s %v: allowed %v, want %v", c.req.Action, c.req.Resource, c.req.Context["aws:SourceIp"], d.Allowed, c.want)
		}
	}
}

func TestPolicyLoadRefusesWhatItCannotEvaluate(t *testing.T) {
	for _, p := range []string{
		`{"Version":"2012-10-17","Statement":[{"Effect":"Allow","NotAction":"x","Resource":"*"}]}`,
		`{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"x","Resource":"*","Condition":{"StringLike":{"k":"v"}}}]}`,
		`{"Version":"2008-10-17","Statement":[{"Effect":"Allow","Action":"x","Resource":"*"}]}`,
		`{"Version":"2012-10-17","Statement":[{"Effect":"Maybe","Action":"x","Resource":"*"}]}`,
	} {
		if _, err := LoadPolicy([]byte(p)); err == nil {
			t.Errorf("loaded %s", p)
		}
	}
	p, _ := LoadPolicy([]byte(`{"Version":"2012-10-17","Statement":[
		{"Effect":"Allow","Action":"route53:*","Resource":"*"},
		{"Effect":"Deny","Action":"route53:ChangeResourceRecordSets","Resource":"arn:aws:route53:::hostedzone/*"}]}`))
	if d := p.Evaluate(Request{Action: "route53:ChangeResourceRecordSets", Resource: "arn:aws:route53:::hostedzone/Z1"}); d.Allowed {
		t.Error("an explicit Deny did not win")
	}
	if d := p.Evaluate(Request{Action: "route53:GetChange", Resource: "arn:aws:route53:::change/C1"}); !d.Allowed {
		t.Error("a wildcard Allow did not match")
	}
}

func TestNormalizeRecordName(t *testing.T) {
	for in, want := range map[string]string{
		"_ACME-Challenge.App.Lem.GG.": "_acme-challenge.app.lem.gg",
		"*.u.lem.gg":                  `\052.u.lem.gg`,
		"a b.example":                 `a\040b.example`,
	} {
		if got := NormalizeRecordName(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func query(t *testing.T, d *DNS, name string, typ dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	b := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: 7, RecursionDesired: true})
	_ = b.StartQuestions()
	_ = b.Question(dnsmessage.Question{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET})
	req, _ := b.Finish()
	out, err := d.Answer(req, "192.0.2.99")
	if err != nil {
		t.Fatal(err)
	}
	var m dnsmessage.Message
	if err := m.Unpack(out); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestDNS(t *testing.T) {
	a, srv := newAPI(t)
	d := &DNS{Zone: a.Zone, SelfIP: "192.0.2.2"}
	if m := query(t, d, "x1.u.lem.test.", dnsmessage.TypeA); len(m.Answers) != 1 ||
		m.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{192, 0, 2, 20} {
		t.Fatalf("wildcard A: %+v", m)
	}
	if m := query(t, d, "nope.lem.test.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeNameError || len(m.Authorities) != 1 {
		t.Fatalf("NXDOMAIN: %+v", m)
	}
	if m := query(t, d, "example.com.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeRefused {
		t.Fatalf("outside the zone: %+v", m)
	}
	d.Views = map[string]map[string]string{"192.0.2.99": {"app.lem.test": "192.0.2.21"}}
	if m := query(t, d, "app.lem.test.", dnsmessage.TypeA); len(m.Answers) != 1 ||
		m.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{192, 0, 2, 21} {
		t.Fatalf("view: %+v", m)
	}
	d.Views = nil
	if m := query(t, d, "lem.test.", dnsmessage.TypeSOA); len(m.Answers) != 1 || !m.Authoritative {
		t.Fatalf("SOA: %+v", m)
	}
	if m := query(t, d, "lem.test.", dnsmessage.TypeNS); len(m.Answers) != 1 || len(m.Additionals) != 1 {
		t.Fatalf("NS: %+v", m)
	}
	change(t, srv, "AKIATEST", "UPSERT", "_acme-challenge.app.lem.test.", "TXT")
	m := query(t, d, "_acme-challenge.app.lem.test.", dnsmessage.TypeTXT)
	if len(m.Answers) != 1 || m.Answers[0].Body.(*dnsmessage.TXTResource).TXT[0] != "tok" {
		t.Fatalf("TXT: %+v", m)
	}
}

// The frames on another domain (ADR-0013 §7.1): a static zone whose
// _acme-challenge is a CNAME into the API's zone. A TXT query of the alias
// gets the CNAME and the TXT record the API wrote at its target, as a
// resolver answers (pebble's validation); a CNAME query gets the CNAME alone
// (lego following it).
func TestDNSCNAME(t *testing.T) {
	a, srv := newAPI(t)
	p, err := LoadPolicy([]byte(strings.Replace(testPolicy, `"_acme-challenge.u.lem.test"`, `"lemhost-test.acme.lem.test"`, 1)))
	if err != nil {
		t.Fatal(err)
	}
	a.Policy = p
	frames := NewZone("", "lemhost.test", map[string]string{"*.lemhost.test": "192.0.2.20"})
	frames.SetCNAME("_acme-challenge.lemhost.test", "lemhost-test.acme.lem.test")
	d := &DNS{Zone: a.Zone, Static: []*Zone{frames}, SelfIP: "192.0.2.2"}
	if m := query(t, d, "x1.lemhost.test.", dnsmessage.TypeA); len(m.Answers) != 1 {
		t.Fatalf("static zone's wildcard A: %+v", m)
	}
	if m := query(t, d, "lemhost.test.", dnsmessage.TypeSOA); len(m.Answers) != 1 ||
		m.Answers[0].Header.Name.String() != "lemhost.test." {
		t.Fatalf("static zone's SOA: %+v", m)
	}
	m := query(t, d, "_acme-challenge.lemhost.test.", dnsmessage.TypeCNAME)
	if len(m.Answers) != 1 || m.Answers[0].Body.(*dnsmessage.CNAMEResource).CNAME.String() != "lemhost-test.acme.lem.test." {
		t.Fatalf("CNAME: %+v", m)
	}
	if m := query(t, d, "_acme-challenge.lemhost.test.", dnsmessage.TypeTXT); m.RCode != dnsmessage.RCodeNameError || len(m.Answers) != 1 {
		t.Fatalf("CNAME to nothing yet: %+v", m)
	}
	if got := change(t, srv, "AKIATEST", "UPSERT", "lemhost-test.acme.lem.test.", "TXT"); got != 200 {
		t.Fatalf("UPSERT at the alias's target: %d", got)
	}
	m = query(t, d, "_acme-challenge.lemhost.test.", dnsmessage.TypeTXT)
	if len(m.Answers) != 2 || m.Answers[1].Body.(*dnsmessage.TXTResource).TXT[0] != "tok" {
		t.Fatalf("TXT through the CNAME: %+v", m)
	}
	// The fake's own behaviour, not a production control: the policy under
	// test no longer names the frames' challenge name, so the fake refuses
	// it (in production what keeps lego's key off the frames' zone is the
	// policy's resource, the dashboard's zone alone).
	if got := change(t, srv, "AKIATEST", "UPSERT", "_acme-challenge.lemhost.test.", "TXT"); got == 200 {
		t.Fatalf("the fake let the key write a name its policy does not list")
	}
}

func TestEcho(t *testing.T) {
	srv := httptest.NewServer(Echo{})
	defer srv.Close()
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/x?y=1", nil)
	req.Header.Set("Cookie", "a=b")
	req.Header.Set("Origin", "https://app.lem.test")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var r EchoReply
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		t.Fatal(err)
	}
	if r.URI != "/x?y=1" || r.CookieLen != 3 || r.Headers["Origin"][0] != "https://app.lem.test" || r.Headers["Cookie"] != nil {
		t.Fatalf("%+v", r)
	}
}

func TestEchoHold(t *testing.T) {
	old := HoldFor
	HoldFor = 300 * time.Millisecond
	defer func() { HoldFor = old }()
	srv := httptest.NewServer(Echo{})
	defer srv.Close()
	for _, c := range []struct {
		path string
		held bool
	}{{"/v1/__echo_hold", true}, {"/v1/x", false}} {
		start := time.Now()
		resp, err := http.Get(srv.URL + c.path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if took := time.Since(start); (took >= HoldFor) != c.held {
			t.Fatalf("%s: answered after %s, held %v", c.path, took, c.held)
		}
	}
}
