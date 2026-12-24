// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Command lost-status refuses the shell scripts that lose the status a check
// stands on. scripts/check-lost-status.sh runs it and says what it refuses.
//
// It reads a tar of files on its input, and exits 1 after naming each line.
package main

import (
	"archive/tar"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var shebang = regexp.MustCompile(`^#!.*[/ ](ba|da)?sh( |\n|$)`)

func main() {
	report := &report{said: map[string]bool{}}
	read, err := checkArchive(report, os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, "check-lost-status:", err)
		os.Exit(1)
	}
	if read == 0 {
		fmt.Fprintln(os.Stderr, "check-lost-status: no shell script found")
		os.Exit(1)
	}
	if len(report.said) > 0 {
		os.Exit(1)
	}
}

func checkArchive(report *report, input io.Reader) (read int, err error) {
	archive := tar.NewReader(input)
	for {
		header, err := archive.Next()
		if err == io.EOF {
			return read, nil
		}
		if err != nil {
			return read, err
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		code, err := io.ReadAll(archive)
		if err != nil {
			return read, err
		}
		file := script{report: report, file: header.Name, firstLine: 1}
		switch {
		case strings.HasSuffix(file.file, ".yml"):
			checkWorkflow(file, string(code))
		case strings.HasSuffix(file.file, ".sh") || shebang.Match(code):
			file.checkFile(string(code))
		default:
			continue
		}
		read++
	}
}

type report struct {
	said map[string]bool
}

func (r *report) refuse(file string, line uint, why string) {
	message := fmt.Sprintf("check-lost-status: %s:%d: %s", file, line, why)
	if !r.said[message] {
		r.said[message] = true
		fmt.Fprintln(os.Stderr, message)
	}
}

// script is a file, or code that one holds from firstLine on.
type script struct {
	report    *report
	file      string
	firstLine uint
	code      string
}

func (s script) refuse(at syntax.Pos, why string) {
	s.report.refuse(s.file, s.line(at), why)
}

func (s script) line(at syntax.Pos) uint {
	return s.firstLine + at.Line() - 1
}

func (s script) source(node syntax.Node) string {
	return s.code[node.Pos().Offset():node.End().Offset()]
}

func (s *script) parse(code string) (*syntax.File, error) {
	s.code = code
	return syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(code), "")
}

func (s script) checkFile(code string) {
	s.checkWhole(code, func(tree *syntax.File) options {
		return optionsOfFile(s.file, code, tree)
	})
}

// checkWhole refuses code that the parser cannot read.
func (s script) checkWhole(code string, optionsOf func(*syntax.File) options) {
	const instead = "if `bash -n` accepts this file, quote the word or rewrite the line"
	tree, err := s.parse(code)
	switch err := err.(type) {
	case nil:
	case syntax.ParseError:
		s.refuse(err.Pos, fmt.Sprintf("cannot be read: %s: %s", err.Text, instead))
		return
	case syntax.LangError:
		at := err.Pos
		err.Pos = syntax.Pos{}
		s.refuse(at, fmt.Sprintf("cannot be read: %s: %s", strings.TrimPrefix(err.Error(), "?:?: "), instead))
		return
	default:
		s.report.refuse(s.file, s.firstLine, fmt.Sprintf("cannot be read: %v", err))
		return
	}
	if s.readsAsBashDoes(tree) {
		s.checkList(tree.Stmts, somebody, optionsOf(tree))
	}
}

// readsAsBashDoes refuses what the parser accepts and bash does not.
func (s script) readsAsBashDoes(tree *syntax.File) bool {
	reads := true
	syntax.Walk(tree, func(node syntax.Node) bool {
		switch node := node.(type) {
		case *syntax.Redirect:
			if isHereDocument(node) && !node.ClosePos.IsValid() {
				reads = false
				s.refuse(node.OpPos, fmt.Sprintf("cannot be read: no line `%s` ends this here-document", s.text(node.Word)))
			}
		case *syntax.FuncDecl:
			if !isCompound(functionBody(node)) {
				reads = false
				s.refuse(node.Pos(), fmt.Sprintf("cannot be read: `%s()` is followed by no `{`", node.Name.Value))
			}
		}
		return true
	})
	return reads
}

func isCompound(statement *syntax.Stmt) bool {
	switch statement.Cmd.(type) {
	case *syntax.Block, *syntax.Subshell, *syntax.IfClause, *syntax.WhileClause, *syntax.ForClause,
		*syntax.CaseClause, *syntax.ArithmCmd, *syntax.TestClause:
		return !statement.Negated
	}
	return false
}

// checkString checks code that a string holds, from LINE of this script on.
// One that is no whole program, but a part of one or plain text, is let be.
func (s script) checkString(code string, line uint, reader reader, inherited options) {
	s.firstLine = line
	if tree, err := s.parse(code); err == nil {
		s.checkList(tree.Stmts, reader, inherited.with(tree))
	}
}
