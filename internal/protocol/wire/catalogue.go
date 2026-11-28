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

package wire

import (
	"fmt"
	"sort"
	"strings"
)

// Catalogue renders docs/protocol/messages.md from the schema. A test
// fails if the committed file differs, so the document cannot drift from
// the contract.
func Catalogue() []byte {
	s := theSchema
	var b strings.Builder
	w := func(format string, args ...any) { fmt.Fprintf(&b, format, args...) }
	w("# Lem wire messages (v%d)\n\n", s.Version)
	w("<!-- Generated from internal/protocol/wire/schema.json by internal/protocol/wire/gen. Do not edit. -->\n\n")
	w("Every message that crosses a boundary between the control plane (CP), the host agent, the\n")
	w("dashboard (D) and a resource frame. The contract is `internal/protocol/wire/schema.json`; the Go\n")
	w("types are `internal/protocol/wire`, the browser validator is `internal/control/web/lem-wire.js`,\n")
	w("and golden examples are in `protocol/vectors/wire/`.\n\n")
	w("**Rules for every channel.** A message is one JSON object (a `postMessage` value for frames), at\n")
	w("most %d levels deep, with no member duplicated even under ASCII case folding. Unknown message\n", s.MaxDepth)
	w("types and unknown members are refused. Integers are canonical and non-negative. Lengths are UTF-8\n")
	w("bytes. Binary values are unpadded base64url. Times are Unix milliseconds. No field carries\n")
	w("terminal bytes, HTTP content or secrets other than the CP's own (TURN credentials, permits).\n\n")

	w("## Summary\n\n| Channel | Messages | Cap | Version |\n|---|---|---|---|\n")
	total := 0
	for _, c := range s.Channels {
		total += len(c.Messages)
		ver := "`v: 1` in every message"
		if c.Discriminator == "" {
			ver = "`/v1/` in the path"
		} else if c.Name == ChanOperation {
			ver = "the carrying channel's"
		}
		w("| [%s](#%s) | %d | %s | %s |\n", c.Name, anchor(c.Name), len(c.Messages), size(c.MaxBytes), ver)
	}
	w("| **total** | **%d** | | |\n\n", total)

	for _, c := range s.Channels {
		w("## %s\n\n", c.Name)
		w("%s. %s. Defined by %s. Cap: %s per message.\n\n", c.Title, c.Transport, c.ADR, size(c.MaxBytes))
		if c.Discriminator != "" {
			env := []string{fmt.Sprintf("`%s` (the message name)", c.Discriminator)}
			for _, f := range c.Envelope {
				env = append(env, fmt.Sprintf("`%s` %s", f.Name, describe(f.Spec)))
			}
			w("Envelope: %s, beside the message's own members.\n\n", strings.Join(env, ", "))
		} else {
			w("No envelope: the endpoint names the body.\n\n")
		}
		w("| Name | Direction | When | Fields | Cap | ADR |\n|---|---|---|---|---|---|\n")
		for _, m := range c.Messages {
			when := m.When
			if m.Endpoint != "" {
				when = "`" + m.Endpoint + "`" + map[bool]string{true: ". " + m.When, false: ""}[m.When != ""]
			}
			fields := []string{}
			if m.Empty {
				fields = append(fields, "empty body")
			}
			for _, f := range m.Fields {
				opt := ""
				if m.Optional[f.Name] {
					opt = "?"
				}
				fields = append(fields, fmt.Sprintf("`%s%s` %s", f.Name, opt, describe(f.Spec)))
			}
			if len(fields) == 0 {
				fields = append(fields, "none")
			}
			capS := "—"
			if m.MaxBytes > 0 {
				capS = size(m.MaxBytes)
			}
			w("| `%s` | %s | %s | %s | %s | %s |\n", m.Name, m.Dir, esc(when), strings.Join(fields, "; "), capS, m.ADR)
		}
		w("\n")
	}

	w("## Types\n\n| Type | Definition |\n|---|---|\n")
	types := append([]Field(nil), s.Types...)
	sort.SliceStable(types, func(i, j int) bool { return types[i].Name < types[j].Name })
	for _, t := range types {
		d := describeInline(t.Spec)
		if t.Spec.Doc != "" {
			d += ". " + t.Spec.Doc
		}
		w("| `%s` | %s |\n", t.Name, esc(d))
	}
	w("\n## Control-channel close codes\n\n| Code | Meaning |\n|---|---|\n")
	w("| 4000 | Re-authenticate: session limit (24 h) or a changed anchor set |\n")
	w("| 4001 | Any authentication failure, unknown machine included |\n")
	w("| 4002 | Protocol: oversize, malformed, unknown type or member, other `v` |\n")
	w("| 4009 | Superseded by a newer session of the same machine |\n")
	w("| 4010 | Machine revoked: the agent stops retrying |\n")
	return []byte(b.String())
}

func anchor(s string) string { return strings.ToLower(s) }

func size(n int) string {
	if n%1024 == 0 {
		return fmt.Sprintf("%d KiB", n/1024)
	}
	return fmt.Sprintf("%d B", n)
}

func esc(s string) string { return strings.ReplaceAll(s, "|", "\\|") }

// describe names a type reference, or describes an inline spec.
func describe(sp *Spec) string {
	if sp.Ref != "" {
		return "`" + sp.Ref + "`"
	}
	return describeInline(sp)
}

func describeInline(sp *Spec) string {
	switch {
	case sp.Ref != "":
		return "`" + sp.Ref + "`"
	case len(sp.OneOf) > 0:
		alts := make([]string, len(sp.OneOf))
		for i, o := range sp.OneOf {
			alts[i] = describe(o)
		}
		return "one of " + strings.Join(alts, " \\| ")
	case sp.Const != nil:
		return "`" + string(sp.Const) + "`"
	case len(sp.Enum) > 0:
		vals := make([]string, len(sp.Enum))
		for i, e := range sp.Enum {
			vals[i] = string(e)
		}
		return "`" + strings.Join(vals, "` \\| `") + "`"
	}
	switch sp.Type {
	case "string":
		parts := []string{"string"}
		if sp.Format != "" {
			parts = append(parts, sp.Format)
		}
		if sp.pattern != "" {
			parts = append(parts, "`"+esc(sp.pattern)+"`")
		}
		if sp.MaxLen > 0 {
			parts = append(parts, fmt.Sprintf("%d..%d B", sp.MinLen, sp.MaxLen))
		}
		return strings.Join(parts, " ")
	case "integer":
		lo, hi := "0", "2^53−1"
		if sp.Min != nil {
			lo = fmt.Sprint(*sp.Min)
		}
		if sp.Max != nil && *sp.Max != 9007199254740991 {
			hi = fmt.Sprint(*sp.Max)
		}
		return "integer " + lo + ".." + hi
	case "boolean":
		return "boolean"
	case "array":
		n := "∞"
		if sp.MaxItems >= 0 {
			n = fmt.Sprint(sp.MaxItems)
		}
		return fmt.Sprintf("array of %s (%d..%s)", describe(sp.Items), sp.MinItems, n)
	case "object":
		if len(sp.Fields) == 0 {
			return "`{}`"
		}
		parts := make([]string, len(sp.Fields))
		for i, f := range sp.Fields {
			opt := ""
			if sp.Optional[f.Name] {
				opt = "?"
			}
			parts[i] = f.Name + opt + ": " + describe(f.Spec)
		}
		return "{" + strings.Join(parts, ", ") + "}"
	}
	return "?"
}
