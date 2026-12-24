// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// reader is who reads a status.
type reader int

const (
	dropped  reader = iota // by `|| true`, which says so
	nobody                 // it is lost
	errexit                // `set -e`, which a `!` does not stop
	lastPass               // whoever reads a loop's, which is its last pass's
	somebody
)

func (s script) checkList(list []*syntax.Stmt, last reader, options options) {
	each := nobody
	if options.errexit {
		each = errexit
	}
	for i, statement := range list {
		reader := each
		switch {
		case statement.Background || statement.Coprocess:
			reader = nobody
		case i == len(list)-1:
			reader = max(last, each)
		case s.asksForStatus(list[i+1]):
			reader = somebody
		}
		s.checkStatement(statement, reader, options)
	}
}

// asksForStatus is whether a statement reads the status of the one before it.
func (s script) asksForStatus(statement *syntax.Stmt) bool {
	if call, ok := statement.Cmd.(*syntax.CallExpr); ok && len(call.Args) == 1 && len(call.Assigns) == 0 {
		switch call.Args[0].Lit() {
		case "return", "exit":
			return true
		}
	}
	asks := false
	syntax.Walk(statement, func(node syntax.Node) bool {
		if expansion, ok := node.(*syntax.ParamExp); ok && expansion.Param != nil {
			asks = asks || expansion.Param.Value == "?" || expansion.Param.Value == "PIPESTATUS"
		}
		return !asks
	})
	return asks
}

func isPipe(binary *syntax.BinaryCmd) bool {
	return binary.Op == syntax.Pipe || binary.Op == syntax.PipeAll
}

func (s script) checkStatement(statement *syntax.Stmt, reader reader, options options) {
	if statement.Negated {
		if reader != somebody && reader != dropped {
			s.refuseBare(statement, reader)
			reader = nobody
		}
		options.errexit = false
	}
	s.checkRedirects(statement, options)
	binary, ok := statement.Cmd.(*syntax.BinaryCmd)
	switch {
	case !ok:
		s.checkCommand(statement, max(reader, nobody), options)
	case isPipe(binary):
		s.checkPipeline(statement, max(reader, nobody), options)
	default:
		tested := options
		tested.errexit = false
		if binary.Op == syntax.OrStmt && isTrue(binary.Y) {
			s.checkStatement(binary.X, dropped, tested)
		} else {
			s.checkStatement(binary.X, somebody, tested)
		}
		s.checkStatement(binary.Y, reader, options)
	}
}

func isTrue(statement *syntax.Stmt) bool {
	call, ok := statement.Cmd.(*syntax.CallExpr)
	return ok && !statement.Negated && len(call.Args) == 1 && (call.Args[0].Lit() == "true" || call.Args[0].Lit() == ":")
}

// isNeverFalse is whether a writer ends true however it ends: { ...; X || true; }
func isNeverFalse(statement *syntax.Stmt) bool {
	block, ok := statement.Cmd.(*syntax.Block)
	if !ok {
		return false
	}
	last, ok := block.Stmts[len(block.Stmts)-1].Cmd.(*syntax.BinaryCmd)
	return ok && last.Op == syntax.OrStmt && isTrue(last.Y)
}

func (s script) checkPipeline(pipeline *syntax.Stmt, reader reader, options options) {
	stages := stagesOf(pipeline)
	writerCanFail := false
	for i, stage := range stages {
		if options.pipefail && reader != nobody && writerCanFail {
			if name := s.leavingReader(stage); name != "" {
				s.refuse(stage.Pos(), fmt.Sprintf("%s may leave before its input ends: the writer then dies of SIGPIPE, and pipefail makes the pipeline false whatever was found. Read it all: %s", name, instead[name]))
			}
		}
		writerCanFail = writerCanFail || !isNeverFalse(stage)
		stageReader := nobody
		if options.pipefail || i == len(stages)-1 {
			stageReader = reader
		}
		s.checkRedirects(stage, options)
		s.checkCommand(stage, stageReader, options)
	}
}

func stagesOf(statement *syntax.Stmt) []*syntax.Stmt {
	if binary, ok := statement.Cmd.(*syntax.BinaryCmd); ok && isPipe(binary) {
		return append(stagesOf(binary.X), stagesOf(binary.Y)...)
	}
	return []*syntax.Stmt{statement}
}

func (s script) checkCommand(statement *syntax.Stmt, reader reader, options options) {
	tested := options
	tested.errexit = false
	body := min(reader, lastPass)
	switch command := statement.Cmd.(type) {
	case *syntax.Block:
		s.checkList(command.Stmts, reader, options)
	case *syntax.Subshell:
		s.checkList(command.Stmts, reader, options)
	case *syntax.IfClause:
		for branch := command; branch != nil; branch = branch.Else {
			s.checkList(branch.Cond, somebody, tested)
			s.checkList(branch.Then, reader, options)
		}
	case *syntax.WhileClause:
		s.checkList(command.Cond, somebody, tested)
		s.checkList(command.Do, body, options)
	case *syntax.ForClause:
		s.checkSubstitutions(command.Loop, nobody, tested)
		s.checkList(command.Do, body, options)
	case *syntax.CaseClause:
		s.checkSubstitutions(command.Word, nobody, tested)
		for _, item := range command.Items {
			for _, pattern := range item.Patterns {
				s.checkSubstitutions(pattern, nobody, tested)
			}
			s.checkList(item.Stmts, reader, options)
		}
	case *syntax.FuncDecl:
		if command.Body == functionBody(command) {
			reader = somebody
		}
		s.checkStatement(command.Body, reader, options)
	case *syntax.TimeClause:
		if command.Stmt != nil {
			s.checkStatement(command.Stmt, reader, options)
		}
	case *syntax.CoprocClause:
		s.checkStatement(command.Stmt, nobody, options)
	case *syntax.CallExpr:
		s.checkCall(statement, command, reader, options)
	case syntax.Command:
		s.checkSubstitutions(command, nobody, tested)
	}
}

// functionBody is the command between a function's braces: the parser's Body
// also has the `&& b` or `| b` behind them.
func functionBody(function *syntax.FuncDecl) *syntax.Stmt {
	body := function.Body
	for {
		binary, ok := body.Cmd.(*syntax.BinaryCmd)
		if !ok {
			return body
		}
		body = binary.X
	}
}

func (s script) checkSubstitutions(node syntax.Node, reader reader, options options) {
	commands, processes := substitutions(node)
	for _, command := range commands {
		s.checkList(command.Stmts, reader, options)
	}
	for _, process := range processes {
		s.checkList(process.Stmts, nobody, options)
	}
}

var hereProgram = regexp.MustCompile(`^#!.*\b(ba|da)?sh\b`)

func (s script) checkRedirects(statement *syntax.Stmt, options options) {
	options.errexit = false
	for _, redirect := range statement.Redirs {
		s.checkSubstitutions(redirect, nobody, options)
		if isHereDocument(redirect) && hereProgram.MatchString(s.hereDocumentText(redirect)) {
			s.checkHereDocument(redirect, nil)
		}
	}
}

func (s script) checkHereDocument(redirect *syntax.Redirect, flags []string) {
	if redirect.Hdoc != nil {
		s.checkString(s.hereDocumentText(redirect), s.line(redirect.Hdoc.Pos()), somebody, options{}.withFlags(flags))
	}
}

// An assignment alone has the status of its last $(...).
func (s script) checkCall(statement *syntax.Stmt, call *syntax.CallExpr, reader reader, options options) {
	tested := options
	tested.errexit = false
	for i, assign := range call.Assigns {
		if i == len(call.Assigns)-1 && len(call.Args) == 0 {
			s.checkSubstitutions(assign, reader, tested)
		} else {
			s.checkSubstitutions(assign, nobody, tested)
		}
	}
	for _, word := range call.Args {
		s.checkSubstitutions(word, nobody, tested)
	}
	s.checkCodeInArguments(statement, call.Args, options)
}

// behind is what follows NAME, which another command may be given to run.
func behind(name string, words []*syntax.Word) []*syntax.Word {
	for i, word := range words {
		if word.Lit() == name {
			return words[i+1:]
		}
	}
	return nil
}

func (s script) checkCodeInArguments(statement *syntax.Stmt, words []*syntax.Word, inherited options) {
	if evaluated := behind("eval", words); len(evaluated) > 0 {
		s.checkString(strings.Join(s.texts(evaluated), " "), s.line(evaluated[0].Pos()), somebody, inherited)
	}
	if trapped := behind("trap", words); len(trapped) > 1 {
		s.checkString(s.text(trapped[0]), s.line(trapped[0].Pos()), nobody, inherited)
	}
	for _, word := range behind("ssh", words) {
		if text := s.text(word); isQuoted(word) && strings.ContainsAny(text, " \n") {
			s.checkString(text, s.line(word.Pos()), somebody, options{})
		}
	}
	s.checkShellCode(statement, words)
}

var (
	shell     = regexp.MustCompile(`(^|/)(ba|da)?sh$`)
	codeFlag  = regexp.MustCompile(`^-\w*c$`)
	inputFlag = regexp.MustCompile(`^-\w*s`)
)

// checkShellCode reads what `bash -c CODE` and `bash <<CODE` run, behind any
// command that starts one.
func (s script) checkShellCode(statement *syntax.Stmt, words []*syntax.Word) {
	inShell, readsInput := false, false
	var flags []string
	for i, word := range words {
		text := s.text(word)
		switch {
		case shell.MatchString(text):
			inShell, readsInput, flags = true, false, nil
		case inShell && codeFlag.MatchString(text) && i+1 < len(words):
			code := words[i+1]
			s.checkString(s.text(code), s.line(code.Pos()), somebody, options{}.withFlags(append(flags, text)))
			return
		case strings.HasPrefix(text, "-") || strings.HasPrefix(text, "+") || text == "pipefail":
			flags = append(flags, text)
			readsInput = readsInput || inputFlag.MatchString(text)
		case !readsInput:
			inShell = false
		}
	}
	if !inShell {
		return
	}
	for _, redirect := range statement.Redirs {
		if isHereDocument(redirect) {
			s.checkHereDocument(redirect, flags)
		}
	}
}

func (s script) refuseBare(statement *syntax.Stmt, reader reader) {
	command := "it"
	if first := firstWord(statement); first != nil {
		command = s.source(first)
	}
	if reader == lastPass {
		s.refuse(statement.Pos(), fmt.Sprintf("only the loop's last pass gives its status, so this `!` is lost on every other: write `if %s ...; then echo why; return 1; fi`", command))
		return
	}
	s.refuse(statement.Pos(), fmt.Sprintf("nothing reads this `!`, and `set -e` does not stop at one: write `if %s ...; then echo why; exit 1; fi`, or `&&` to what follows", command))
}

func firstWord(statement *syntax.Stmt) *syntax.Word {
	if call, ok := stagesOf(statement)[0].Cmd.(*syntax.CallExpr); ok && len(call.Args) > 0 {
		return call.Args[0]
	}
	return nil
}
