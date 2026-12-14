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
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
			t.Errorf("%s %s %s %s: %d, want %d", c.key, c.action, c.name, c.typ, got, c.want)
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
			t.Errorf("%s %s %v: allowed %v, want %v", c.req.Action, c.req.Resource, c.req.Context["aws:SourceIp"], d.Allowed, c.want)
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
