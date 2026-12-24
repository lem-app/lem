// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var (
	escaped         = regexp.MustCompile(`(?s)\\(.)`)
	escapedInQuotes = regexp.MustCompile("\\\\([$`\"\\\\])")
	escapedInBody   = regexp.MustCompile("\\\\([$`\\\\])")
)

// text is a word without its quotes, an expansion standing as it is written.
func (s script) text(word *syntax.Word) string {
	var text strings.Builder
	for _, part := range word.Parts {
		switch part := part.(type) {
		case *syntax.Lit:
			text.WriteString(escaped.ReplaceAllString(strings.ReplaceAll(part.Value, "\\\n", ""), "$1"))
		case *syntax.SglQuoted:
			text.WriteString(part.Value)
		case *syntax.DblQuoted:
			text.WriteString(s.unescaped(part.Parts, escapedInQuotes))
		default:
			text.WriteString(s.source(part))
		}
	}
	return text.String()
}

func (s script) unescaped(parts []syntax.WordPart, escapes *regexp.Regexp) string {
	var text strings.Builder
	for _, part := range parts {
		if literal, ok := part.(*syntax.Lit); ok {
			text.WriteString(escapes.ReplaceAllString(literal.Value, "$1"))
		} else {
			text.WriteString(s.source(part))
		}
	}
	return text.String()
}

func (s script) texts(words []*syntax.Word) []string {
	texts := make([]string, len(words))
	for i, word := range words {
		texts[i] = s.text(word)
	}
	return texts
}

func isHereDocument(redirect *syntax.Redirect) bool {
	return redirect.Op == syntax.Hdoc || redirect.Op == syntax.DashHdoc
}

func (s script) hereDocumentText(redirect *syntax.Redirect) string {
	if redirect.Hdoc == nil {
		return ""
	}
	if isQuoted(redirect.Word) || strings.Contains(s.source(redirect.Word), `\`) {
		return redirect.Hdoc.Lit()
	}
	return s.unescaped(redirect.Hdoc.Parts, escapedInBody)
}

func isQuoted(word *syntax.Word) bool {
	for _, part := range word.Parts {
		switch part.(type) {
		case *syntax.SglQuoted, *syntax.DblQuoted:
			return true
		}
	}
	return false
}

// substitutions are the outermost $(...) and <(...) of a node.
func substitutions(node syntax.Node) (commands []*syntax.CmdSubst, processes []*syntax.ProcSubst) {
	syntax.Walk(node, func(node syntax.Node) bool {
		switch node := node.(type) {
		case *syntax.CmdSubst:
			commands = append(commands, node)
			return false
		case *syntax.ProcSubst:
			processes = append(processes, node)
			return false
		}
		return true
	})
	return commands, processes
}
