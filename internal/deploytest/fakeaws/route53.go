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
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Zone is one hosted zone: its static A records (name → address, a name
// may be a "*." wildcard) and the record sets the API writes.
type Zone struct {
	ID   string // without the /hostedzone/ prefix
	Apex string // lower case, no trailing dot

	mu      sync.Mutex
	a       map[string]string
	cname   map[string]string // static CNAME records: name → target
	rrsets  map[string]*RRSet // key: name + "|" + type
	changes int
}

// RRSet is one record set written through the API.
type RRSet struct {
	Name   string // lower case, no trailing dot
	Type   string
	TTL    int64
	Values []string
}

// NewZone is an empty zone with the given static A records.
func NewZone(id, apex string, a map[string]string) *Zone {
	z := &Zone{ID: id, Apex: strings.TrimSuffix(strings.ToLower(apex), "."), a: map[string]string{}, cname: map[string]string{},
		rrsets: map[string]*RRSet{}}
	for k, v := range a {
		z.a[strings.TrimSuffix(strings.ToLower(k), ".")] = v
	}
	return z
}

// TXT returns the TXT values written for name.
func (z *Zone) TXT(name string) []string {
	z.mu.Lock()
	defer z.mu.Unlock()
	if rs := z.rrsets[canonical(name)+"|TXT"]; rs != nil {
		return append([]string(nil), rs.Values...)
	}
	return nil
}

// A returns the address for name: an exact record, else the closest
// wildcard above it, else "".
func (z *Zone) A(name string) string {
	name = canonical(name)
	z.mu.Lock()
	defer z.mu.Unlock()
	if ip, ok := z.a[name]; ok {
		return ip
	}
	for n := name; strings.Contains(n, "."); {
		_, n, _ = strings.Cut(n, ".")
		if ip, ok := z.a["*."+n]; ok {
			return ip
		}
	}
	return ""
}

// SetCNAME adds a static CNAME record: name is an alias of target.
func (z *Zone) SetCNAME(name, target string) {
	z.mu.Lock()
	defer z.mu.Unlock()
	z.cname[canonical(name)] = canonical(target)
}

// CNAME returns the target name is an alias of, or "".
func (z *Zone) CNAME(name string) string {
	z.mu.Lock()
	defer z.mu.Unlock()
	return z.cname[canonical(name)]
}

// SetA adds a static A record (a "*." wildcard allowed).
func (z *Zone) SetA(name, ip string) {
	z.mu.Lock()
	defer z.mu.Unlock()
	z.a[canonical(name)] = ip
}

// InZone reports whether name is the apex or below it.
func (z *Zone) InZone(name string) bool {
	name = canonical(name)
	return name == z.Apex || strings.HasSuffix(name, "."+z.Apex)
}

func canonical(name string) string { return strings.TrimSuffix(strings.ToLower(name), ".") }

// API is the Route 53 REST API (version 2013-04-01), the calls lego's
// route53 provider makes, each decided by the IAM policy first.
type API struct {
	Zone      *Zone
	Policy    *Policy
	AccessKey string // the only access key id accepted
	Log       func(event string, fields map[string]any)
}

type changeBatchRequest struct {
	XMLName     xml.Name `xml:"ChangeResourceRecordSetsRequest"`
	ChangeBatch struct {
		Changes []struct {
			Action            string `xml:"Action"`
			ResourceRecordSet struct {
				Name            string `xml:"Name"`
				Type            string `xml:"Type"`
				TTL             int64  `xml:"TTL"`
				ResourceRecords []struct {
					Value string `xml:"Value"`
				} `xml:"ResourceRecords>ResourceRecord"`
			} `xml:"ResourceRecordSet"`
		} `xml:"Changes>Change"`
	} `xml:"ChangeBatch"`
}

type changeInfo struct {
	ID          string `xml:"Id"`
	Status      string `xml:"Status"`
	SubmittedAt string `xml:"SubmittedAt"`
}

const xmlns = "https://route53.amazonaws.com/doc/2013-04-01/"

var (
	credRE     = regexp.MustCompile(`Credential=([A-Z0-9]+)/[0-9]{8}/[a-z0-9-]+/route53/aws4_request`)
	rrsetPath  = regexp.MustCompile(`^/2013-04-01/hostedzone/([A-Za-z0-9]+)/rrset/?$`)
	zonePath   = regexp.MustCompile(`^/2013-04-01/hostedzone/([A-Za-z0-9]+)$`)
	changePath = regexp.MustCompile(`^/2013-04-01/change/([A-Za-z0-9]+)$`)
)

func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m := credRE.FindStringSubmatch(r.Header.Get("Authorization"))
	if m == nil || m[1] != a.AccessKey {
		key := ""
		if m != nil {
			key = m[1]
		}
		a.log("route53.unauthenticated", map[string]any{"path": r.URL.Path, "key": key})
		a.fail(w, http.StatusForbidden, "InvalidClientTokenId", "The security token included in the request is invalid.")
		return
	}
	zoneARN := "arn:aws:route53:::hostedzone/" + a.Zone.ID
	switch p := r.URL.Path; {
	case r.Method == http.MethodPost && rrsetPath.MatchString(p):
		if rrsetPath.FindStringSubmatch(p)[1] != a.Zone.ID {
			a.fail(w, http.StatusNotFound, "NoSuchHostedZone", "No hosted zone found with ID: "+rrsetPath.FindStringSubmatch(p)[1])
			return
		}
		a.change(w, r, zoneARN)
	case r.Method == http.MethodGet && rrsetPath.MatchString(p):
		if !a.allowed(w, r, Request{Action: "route53:ListResourceRecordSets", Resource: zoneARN}) {
			return
		}
		a.list(w, r)
	case r.Method == http.MethodGet && zonePath.MatchString(p):
		if !a.allowed(w, r, Request{Action: "route53:GetHostedZone", Resource: zoneARN}) {
			return
		}
		a.write(w, struct {
			XMLName    xml.Name `xml:"GetHostedZoneResponse"`
			Xmlns      string   `xml:"xmlns,attr"`
			HostedZone hostedZone
		}{Xmlns: xmlns, HostedZone: a.hostedZone()})
	case r.Method == http.MethodGet && changePath.MatchString(p):
		id := changePath.FindStringSubmatch(p)[1]
		if !a.allowed(w, r, Request{Action: "route53:GetChange", Resource: "arn:aws:route53:::change/" + id}) {
			return
		}
		a.write(w, struct {
			XMLName    xml.Name   `xml:"GetChangeResponse"`
			Xmlns      string     `xml:"xmlns,attr"`
			ChangeInfo changeInfo `xml:"ChangeInfo"`
		}{Xmlns: xmlns, ChangeInfo: changeInfo{ID: "/change/" + id, Status: "INSYNC", SubmittedAt: time.Now().UTC().Format(time.RFC3339)}})
	case r.Method == http.MethodGet && p == "/2013-04-01/hostedzonesbyname":
		if !a.allowed(w, r, Request{Action: "route53:ListHostedZonesByName", Resource: "*"}) {
			return
		}
		a.write(w, struct {
			XMLName     xml.Name     `xml:"ListHostedZonesByNameResponse"`
			Xmlns       string       `xml:"xmlns,attr"`
			HostedZones []hostedZone `xml:"HostedZones>HostedZone"`
			DNSName     string       `xml:"DNSName"`
			IsTruncated bool         `xml:"IsTruncated"`
			MaxItems    string       `xml:"MaxItems"`
		}{Xmlns: xmlns, HostedZones: []hostedZone{a.hostedZone()}, DNSName: r.URL.Query().Get("dnsname"), MaxItems: "100"})
	default:
		a.log("route53.unsupported", map[string]any{"method": r.Method, "path": p})
		a.fail(w, http.StatusBadRequest, "InvalidInput", "this fake does not implement "+r.Method+" "+p)
	}
}

type hostedZone struct {
	ID                     string `xml:"Id"`
	Name                   string `xml:"Name"`
	CallerReference        string `xml:"CallerReference"`
	PrivateZone            bool   `xml:"Config>PrivateZone"`
	ResourceRecordSetCount int    `xml:"ResourceRecordSetCount"`
}

func (a *API) hostedZone() hostedZone {
	return hostedZone{ID: "/hostedzone/" + a.Zone.ID, Name: a.Zone.Apex + ".", CallerReference: "lem-bundle-test", ResourceRecordSetCount: 2}
}

// allowed evaluates the policy, with the caller's address as aws:SourceIp;
// on a deny it answers AccessDenied, as Route 53 does, and says so in the
// log.
func (a *API) allowed(w http.ResponseWriter, r *http.Request, req Request) bool {
	if req.Context == nil {
		req.Context = map[string][]string{}
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		req.Context["aws:SourceIp"] = []string{host}
	}
	d := a.Policy.Evaluate(req)
	a.log("iam.decision", map[string]any{"action": req.Action, "resource": req.Resource, "context": req.Context,
		"allowed": d.Allowed, "by": d.By})
	if !d.Allowed {
		a.fail(w, http.StatusForbidden, "AccessDenied", fmt.Sprintf("User is not authorized to perform: %s on resource: %s", req.Action, req.Resource))
	}
	return d.Allowed
}

func (a *API) change(w http.ResponseWriter, r *http.Request, zoneARN string) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		a.fail(w, http.StatusBadRequest, "InvalidInput", err.Error())
		return
	}
	var req changeBatchRequest
	if err := xml.Unmarshal(body, &req); err != nil || len(req.ChangeBatch.Changes) == 0 {
		a.fail(w, http.StatusBadRequest, "InvalidInput", fmt.Sprintf("bad change batch: %v", err))
		return
	}
	set := func(m map[string]bool) []string {
		out := make([]string, 0, len(m))
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	names, types, actions := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, c := range req.ChangeBatch.Changes {
		names[NormalizeRecordName(c.ResourceRecordSet.Name)] = true
		types[c.ResourceRecordSet.Type] = true
		actions[c.Action] = true
	}
	if !a.allowed(w, r, Request{Action: "route53:ChangeResourceRecordSets", Resource: zoneARN, Context: map[string][]string{
		"route53:ChangeResourceRecordSetsNormalizedRecordNames": set(names),
		"route53:ChangeResourceRecordSetsRecordTypes":           set(types),
		"route53:ChangeResourceRecordSetsActions":               set(actions),
	}}) {
		return
	}
	z := a.Zone
	z.mu.Lock()
	for _, c := range req.ChangeBatch.Changes {
		rs := c.ResourceRecordSet
		key := canonical(rs.Name) + "|" + rs.Type
		switch c.Action {
		case "CREATE", "UPSERT":
			if c.Action == "CREATE" && z.rrsets[key] != nil {
				z.mu.Unlock()
				a.fail(w, http.StatusBadRequest, "InvalidChangeBatch", "Tried to create resource record set but it already exists")
				return
			}
			n := &RRSet{Name: canonical(rs.Name), Type: rs.Type, TTL: rs.TTL}
			for _, v := range rs.ResourceRecords {
				n.Values = append(n.Values, v.Value)
			}
			z.rrsets[key] = n
		case "DELETE":
			delete(z.rrsets, key)
		default:
			z.mu.Unlock()
			a.fail(w, http.StatusBadRequest, "InvalidInput", "unknown action "+c.Action)
			return
		}
		a.log("route53.change", map[string]any{"action": c.Action, "name": canonical(rs.Name), "type": rs.Type})
	}
	z.changes++
	id := "C" + strconv.Itoa(z.changes)
	z.mu.Unlock()
	a.write(w, struct {
		XMLName    xml.Name   `xml:"ChangeResourceRecordSetsResponse"`
		Xmlns      string     `xml:"xmlns,attr"`
		ChangeInfo changeInfo `xml:"ChangeInfo"`
	}{Xmlns: xmlns, ChangeInfo: changeInfo{ID: "/change/" + id, Status: "PENDING", SubmittedAt: time.Now().UTC().Format(time.RFC3339)}})
}

func (a *API) list(w http.ResponseWriter, r *http.Request) {
	type rr struct {
		Value string `xml:"Value"`
	}
	type set struct {
		Name            string `xml:"Name"`
		Type            string `xml:"Type"`
		TTL             int64  `xml:"TTL"`
		ResourceRecords []rr   `xml:"ResourceRecords>ResourceRecord"`
	}
	var out []set
	a.Zone.mu.Lock()
	keys := make([]string, 0, len(a.Zone.rrsets))
	for k := range a.Zone.rrsets {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		rs := a.Zone.rrsets[k]
		s := set{Name: rs.Name + ".", Type: rs.Type, TTL: rs.TTL}
		for _, v := range rs.Values {
			s.ResourceRecords = append(s.ResourceRecords, rr{v})
		}
		out = append(out, s)
	}
	a.Zone.mu.Unlock()
	a.write(w, struct {
		XMLName            xml.Name `xml:"ListResourceRecordSetsResponse"`
		Xmlns              string   `xml:"xmlns,attr"`
		ResourceRecordSets []set    `xml:"ResourceRecordSets>ResourceRecordSet"`
		IsTruncated        bool     `xml:"IsTruncated"`
		MaxItems           string   `xml:"MaxItems"`
	}{Xmlns: xmlns, ResourceRecordSets: out, MaxItems: "300"})
}

func (a *API) write(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "text/xml")
	w.Header().Set("x-amzn-RequestId", "fake-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	_, _ = io.WriteString(w, xml.Header)
	_ = xml.NewEncoder(w).Encode(v)
}

func (a *API) fail(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "text/xml")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, xml.Header)
	_ = xml.NewEncoder(w).Encode(struct {
		XMLName xml.Name `xml:"ErrorResponse"`
		Xmlns   string   `xml:"xmlns,attr"`
		Type    string   `xml:"Error>Type"`
		Code    string   `xml:"Error>Code"`
		Message string   `xml:"Error>Message"`
		ReqID   string   `xml:"RequestId"`
	}{Xmlns: xmlns, Type: "Sender", Code: code, Message: msg, ReqID: "fake"})
}

func (a *API) log(event string, f map[string]any) {
	if a.Log != nil {
		a.Log(event, f)
	}
}
