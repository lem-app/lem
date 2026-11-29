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
	"fmt"
	"net/netip"
	"path"
	"strings"
)

// Policy is an IAM identity policy, as deploy/aws/route53-acme-policy.json
// writes it: the subset of the grammar that policy uses, evaluated as IAM
// does for one identity policy and no other (an explicit Deny wins, else an
// Allow whose Action, Resource and every Condition match, else deny). An
// element or operator outside the subset makes Load fail, so the fake can
// never read a policy more loosely than AWS would.
type Policy struct {
	Statements []Statement
}

// Statement is one policy statement.
type Statement struct {
	Sid       string
	Effect    string
	Actions   []string
	Resources []string
	// Conditions: operator → context key → values.
	Conditions map[string]map[string][]string
}

// operators are the condition operators the evaluator implements; any
// other one makes LoadPolicy fail.
var operators = map[string]bool{
	"StringEquals":              true,
	"ForAllValues:StringEquals": true,
	"ForAnyValue:StringEquals":  true,
	"IpAddress":                 true,
}

// LoadPolicy parses a policy document.
func LoadPolicy(raw []byte) (*Policy, error) {
	var doc struct {
		Version   string            `json:"Version"`
		Statement []json.RawMessage `json:"Statement"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("policy: %w", err)
	}
	if doc.Version != "2012-10-17" {
		return nil, fmt.Errorf("policy: Version %q, want 2012-10-17", doc.Version)
	}
	p := &Policy{}
	for i, rs := range doc.Statement {
		var s struct {
			Sid       string                                `json:"Sid"`
			Effect    string                                `json:"Effect"`
			Action    json.RawMessage                       `json:"Action"`
			Resource  json.RawMessage                       `json:"Resource"`
			Condition map[string]map[string]json.RawMessage `json:"Condition"`
		}
		dec := json.NewDecoder(strings.NewReader(string(rs)))
		dec.DisallowUnknownFields() // NotAction, NotResource, Principal: not in the subset
		if err := dec.Decode(&s); err != nil {
			return nil, fmt.Errorf("policy: statement %d: %w", i, err)
		}
		if s.Effect != "Allow" && s.Effect != "Deny" {
			return nil, fmt.Errorf("policy: statement %d: Effect %q", i, s.Effect)
		}
		st := Statement{Sid: s.Sid, Effect: s.Effect, Conditions: map[string]map[string][]string{}}
		var err error
		if st.Actions, err = stringOrList(s.Action); err != nil || len(st.Actions) == 0 {
			return nil, fmt.Errorf("policy: statement %d: Action: %v", i, err)
		}
		if st.Resources, err = stringOrList(s.Resource); err != nil || len(st.Resources) == 0 {
			return nil, fmt.Errorf("policy: statement %d: Resource: %v", i, err)
		}
		for op, keys := range s.Condition {
			if !operators[op] {
				return nil, fmt.Errorf("policy: statement %d: condition operator %q is not implemented by this fake", i, op)
			}
			st.Conditions[op] = map[string][]string{}
			for k, v := range keys {
				vals, err := stringOrList(v)
				if err != nil {
					return nil, fmt.Errorf("policy: statement %d: %s %s: %v", i, op, k, err)
				}
				// Condition keys are case-insensitive in IAM.
				st.Conditions[op][strings.ToLower(k)] = vals
			}
		}
		p.Statements = append(p.Statements, st)
	}
	return p, nil
}

func stringOrList(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var one string
	if err := json.Unmarshal(raw, &one); err == nil {
		return []string{one}, nil
	}
	var many []string
	if err := json.Unmarshal(raw, &many); err != nil {
		return nil, fmt.Errorf("neither a string nor a list of strings")
	}
	return many, nil
}

// Request is one API call as IAM sees it: the action, the resource ARN and
// the request's context keys (each multi-valued).
type Request struct {
	Action   string
	Resource string
	Context  map[string][]string
}

// Decision is the evaluation's result and the statement that decided it.
type Decision struct {
	Allowed bool
	By      string
}

// Evaluate decides a request.
func (p *Policy) Evaluate(r Request) Decision {
	ctx := map[string][]string{}
	for k, v := range r.Context {
		ctx[strings.ToLower(k)] = v
	}
	allowed := ""
	for i, s := range p.Statements {
		if !s.matches(r.Action, r.Resource, ctx) {
			continue
		}
		name := s.Sid
		if name == "" {
			name = fmt.Sprintf("statement %d", i)
		}
		if s.Effect == "Deny" {
			return Decision{false, name}
		}
		if allowed == "" {
			allowed = name
		}
	}
	if allowed != "" {
		return Decision{true, allowed}
	}
	return Decision{false, "implicit deny"}
}

func (s Statement) matches(action, resource string, ctx map[string][]string) bool {
	if !anyGlob(s.Actions, action, true) || !anyGlob(s.Resources, resource, false) {
		return false
	}
	for op, keys := range s.Conditions {
		for k, want := range keys {
			got, present := ctx[k]
			switch op {
			case "StringEquals":
				// A single-valued key: absent fails; present matches any value.
				if !present || len(got) != 1 || !contains(want, got[0]) {
					return false
				}
			case "ForAllValues:StringEquals":
				// True when every request value is listed, and vacuously true
				// for an absent or empty key (IAM's documented behaviour).
				for _, g := range got {
					if !contains(want, g) {
						return false
					}
				}
			case "IpAddress":
				// A single-valued key, an address in any listed CIDR (a bare
				// address is its /32); absent fails.
				if !present || len(got) != 1 || !inAnyCIDR(got[0], want) {
					return false
				}
			case "ForAnyValue:StringEquals":
				ok := false
				for _, g := range got {
					ok = ok || contains(want, g)
				}
				if !ok {
					return false
				}
			default:
				return false
			}
		}
	}
	return true
}

// anyGlob matches IAM's * and ? wildcards; actions compare case-insensitively.
func anyGlob(patterns []string, s string, fold bool) bool {
	for _, p := range patterns {
		if fold {
			p, s = strings.ToLower(p), strings.ToLower(s)
		}
		// path.Match treats '/' specially; ARNs carry it, so escape nothing
		// and compare segment-free with a translated pattern.
		if globMatch(p, s) {
			return true
		}
	}
	return false
}

// globMatch is * (any run, '/' included) and ? (one character).
func globMatch(p, s string) bool {
	if !strings.ContainsAny(p, "*?") {
		return p == s
	}
	// Replace '/' so that path.Match's '*' crosses it as IAM's does.
	const slash = "\x00"
	ok, err := path.Match(strings.ReplaceAll(escapeBrackets(p), "/", slash), strings.ReplaceAll(s, "/", slash))
	return err == nil && ok
}

func escapeBrackets(p string) string {
	r := strings.NewReplacer(`[`, `\[`, `]`, `\]`, `\`, `\\`)
	return r.Replace(p)
}

func inAnyCIDR(addr string, cidrs []string) bool {
	ip, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	for _, c := range cidrs {
		if !strings.Contains(c, "/") {
			c += "/32"
		}
		if p, err := netip.ParsePrefix(c); err == nil && p.Contains(ip) {
			return true
		}
	}
	return false
}

func contains(list []string, s string) bool {
	for _, l := range list {
		if l == s {
			return true
		}
	}
	return false
}

// NormalizeRecordName is Route 53's form of a name for the
// ChangeResourceRecordSetsNormalizedRecordNames condition key: lower case,
// no trailing dot, and every character other than a-z, 0-9, '-', '_' and
// '.' written as a backslash and three octal digits (so '*' is \052).
func NormalizeRecordName(name string) string {
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	var b strings.Builder
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-', c == '_', c == '.':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, `\%03o`, c)
		}
	}
	return b.String()
}
