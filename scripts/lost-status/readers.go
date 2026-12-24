// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"path"
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// A reader that may leave before its input ends, and what to write instead.
var instead = map[string]string{
	"grep": "`grep X >/dev/null` for `grep -q X`",
	"awk":  "decide in END",
	"head": "`sed -n 1p` for `head -1`",
	"sed":  "`sed -n 1p` for `head -1`",
	"read": "`x=\"$(... | sed -n 1p)\"` for `... | read -r x`",
}

// The commands that run another, each with its options that take a word.
var wrappers = map[string]*regexp.Regexp{
	"command": regexp.MustCompile(`^$`),
	"env":     regexp.MustCompile(`^-[uCS]$`),
	"exec":    regexp.MustCompile(`^-a$`),
	"nice":    regexp.MustCompile(`^-n$`),
	"nohup":   regexp.MustCompile(`^$`),
	"stdbuf":  regexp.MustCompile(`^-[ioe]$`),
	"sudo":    regexp.MustCompile(`^-[ugpCDhRrTt]$`),
	"timeout": regexp.MustCompile(`^-[ks]$`),
}

var assignment = regexp.MustCompile(`^\w+=`)

func unwrapped(texts []string) []string {
	for len(texts) > 0 {
		if assignment.MatchString(texts[0]) {
			texts = texts[1:]
			continue
		}
		wrapper := path.Base(texts[0])
		takesWord := wrappers[wrapper]
		if takesWord == nil {
			break
		}
		texts = texts[1:]
		for len(texts) > 0 && strings.HasPrefix(texts[0], "-") {
			taken := 1
			if takesWord.MatchString(texts[0]) {
				taken = 2
			}
			texts = texts[min(taken, len(texts)):]
		}
		if wrapper == "timeout" && len(texts) > 0 {
			texts = texts[1:]
		}
	}
	return texts
}

// leavingReader names the command by which a stage of a pipeline may leave
// before its input ends, or is empty.
func (s script) leavingReader(stage *syntax.Stmt) string {
	switch command := stage.Cmd.(type) {
	case *syntax.Block:
		return s.leavingInLists(command.Stmts)
	case *syntax.Subshell:
		return s.leavingInLists(command.Stmts)
	case *syntax.IfClause:
		var lists [][]*syntax.Stmt
		for branch := command; branch != nil; branch = branch.Else {
			lists = append(lists, branch.Cond, branch.Then)
		}
		return s.leavingInLists(lists...)
	case *syntax.CallExpr:
		return leavingCommand(unwrapped(s.texts(command.Args)))
	}
	return ""
}

// The last command of the lists to read the input decides.
func (s script) leavingInLists(lists ...[]*syntax.Stmt) string {
	leaving := ""
	for _, list := range lists {
		for _, statement := range list {
			for _, first := range firstStages(statement) {
				if !s.readsNoInput(first) {
					leaving = s.leavingReader(first)
				}
			}
		}
	}
	return leaving
}

// firstStages are the commands of an and-or list that have its input.
func firstStages(statement *syntax.Stmt) []*syntax.Stmt {
	binary, ok := statement.Cmd.(*syntax.BinaryCmd)
	if !ok {
		return []*syntax.Stmt{statement}
	}
	if isPipe(binary) {
		return firstStages(binary.X)
	}
	return append(firstStages(binary.X), firstStages(binary.Y)...)
}

var readNothing = regexp.MustCompile(`^(echo|printf|true|false|:|\[|test|exit|return)$`)

func (s script) readsNoInput(statement *syntax.Stmt) bool {
	for _, redirect := range statement.Redirs {
		switch redirect.Op {
		case syntax.RdrIn, syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
			return redirect.N == nil || redirect.N.Value == "0"
		}
	}
	command, ok := statement.Cmd.(*syntax.CallExpr)
	if !ok {
		return false
	}
	if commands, _ := substitutions(command); len(commands) > 0 {
		return false
	}
	texts := unwrapped(s.texts(command.Args))
	if len(texts) == 0 || readNothing.MatchString(texts[0]) {
		return true
	}
	if !isGrep(texts[0]) {
		return false
	}
	_, files := grep(texts[1:])
	return len(files) > 0 && files[0] != "-"
}

func leavingCommand(texts []string) string {
	if len(texts) == 0 {
		return ""
	}
	name, arguments := path.Base(texts[0]), texts[1:]
	leaves := false
	switch {
	case isGrep(name):
		name = "grep"
		leaves, _ = grep(arguments)
	case name == "head":
		leaves = !allButTheLast.MatchString(strings.Join(arguments, " "))
	case name == "awk" || name == "gawk" || name == "mawk":
		name = "awk"
		leaves = awkLeaves(arguments)
	case name == "sed":
		leaves = sedLeaves(arguments)
	case name == "read":
		leaves = !upToNUL.MatchString(strings.Join(arguments, " "))
	}
	if !leaves {
		return ""
	}
	return name
}

var (
	allButTheLast = regexp.MustCompile(`^(-[nc] ?|--(lines|bytes)=)-`)
	upToNUL       = regexp.MustCompile(`(^| )-\w*d( |$)`)

	grepLeaving   = regexp.MustCompile(`^-[^-efmABCD]*[qmlL]|^--(quiet|silent|max-count|files-with(out)?-match)`)
	grepTakesWord = regexp.MustCompile(`^-[^-efmABCD]*[efmABCD]$`)
	grepPattern   = regexp.MustCompile(`^-[^-efmABCD]*[ef]|^--(regexp|file)=`)
)

func isGrep(name string) bool {
	switch path.Base(name) {
	case "grep", "egrep", "fgrep":
		return true
	}
	return false
}

// grep says whether it may leave early, and the files it is given.
func grep(arguments []string) (leaves bool, files []string) {
	hasPattern := false
	for len(arguments) > 0 {
		argument := arguments[0]
		arguments = arguments[1:]
		if argument == "--" {
			files = append(files, arguments...)
			break
		}
		if !strings.HasPrefix(argument, "-") || argument == "-" {
			files = append(files, argument)
			continue
		}
		leaves = leaves || grepLeaving.MatchString(argument)
		hasPattern = hasPattern || grepPattern.MatchString(argument)
		if grepTakesWord.MatchString(argument) && len(arguments) > 0 {
			arguments = arguments[1:]
		}
	}
	if !hasPattern && len(files) > 0 {
		files = files[1:]
	}
	return leaves, files
}

var (
	awkTakesWord = regexp.MustCompile(`^-[Fv]$`)
	awkString    = regexp.MustCompile(`(?s)"(\\.|[^"\\])*"`)
	awkEnd       = regexp.MustCompile(`\bEND\s*\{`)
	awkExit      = regexp.MustCompile(`\bexit\b`)
)

func awkLeaves(arguments []string) bool {
	for len(arguments) > 0 && strings.HasPrefix(arguments[0], "-") {
		taken := 1
		if awkTakesWord.MatchString(arguments[0]) {
			taken = 2
		}
		arguments = arguments[min(taken, len(arguments)):]
	}
	if len(arguments) == 0 {
		return false
	}
	return awkExit.MatchString(withoutEnd(awkString.ReplaceAllString(arguments[0], "")))
}

func withoutEnd(program string) string {
	for {
		found := awkEnd.FindStringIndex(program)
		if found == nil {
			return program
		}
		depth, end := 1, found[1]
		for ; end < len(program) && depth > 0; end++ {
			switch program[end] {
			case '{':
				depth++
			case '}':
				depth--
			}
		}
		program = program[:found[0]] + program[end:]
	}
}

var (
	sedOption = regexp.MustCompile(`^-[^e]*$`)
	sedQuits  = regexp.MustCompile(`(^|[;{}\n0-9$/])\s*[qQ]\s*\d*\s*($|[;}\n])`)
)

func sedLeaves(arguments []string) bool {
	for _, argument := range arguments {
		if !sedOption.MatchString(argument) && sedQuits.MatchString(argument) {
			return true
		}
	}
	return false
}
