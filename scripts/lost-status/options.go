// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// options are those of the shell that decide who reads a status.
type options struct {
	pipefail bool
	errexit  bool
}

var (
	otherShell   = regexp.MustCompile(`^#!\S*(/|\s)(da)?sh\b`)
	errexitFlag  = regexp.MustCompile(`^-[a-z]*e`)
	settingFlags = regexp.MustCompile(`^-[a-z]*[eu]`)
)

func (o options) withFlags(flags []string) options {
	for _, flag := range flags {
		o.errexit = o.errexit || errexitFlag.MatchString(flag)
		o.pipefail = o.pipefail || flag == "pipefail"
	}
	return o
}

// with adds the options that a program sets anywhere in it.
func (o options) with(tree *syntax.File) options {
	for _, flags := range setFlags(tree) {
		o = o.withFlags(flags)
	}
	return o
}

func setFlags(tree *syntax.File) (all [][]string) {
	syntax.Walk(tree, func(node syntax.Node) bool {
		call, ok := node.(*syntax.CallExpr)
		if !ok || len(call.Args) < 2 || call.Args[0].Lit() != "set" {
			return true
		}
		var flags []string
		for _, word := range call.Args[1:] {
			if word.Lit() == "--" {
				break
			}
			flags = append(flags, word.Lit())
		}
		if len(flags) > 0 && strings.HasPrefix(flags[0], "-") {
			all = append(all, flags)
		}
		return true
	})
	return all
}

// optionsOfFile holds a file that sets none, which others source, to both; and
// a harness section to those of scripts/test/harness-test.sh.
func optionsOfFile(file, code string, tree *syntax.File) options {
	found := options{pipefail: true, errexit: true}
	for _, flags := range setFlags(tree) {
		if settingFlags.MatchString(flags[0]) {
			found = options{}.with(tree)
			break
		}
	}
	if strings.HasPrefix(file, "scripts/test/harness/") {
		found = options{pipefail: true}
	}
	if otherShell.MatchString(code) {
		found.pipefail = false
	}
	return found
}
