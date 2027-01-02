// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The catalogue's prose states limits that live in the engine and the control plane, which this
// package cannot import. Each is read from the code's own constant, so the prose cannot drift.
type docFact struct {
	dir, name string
	unit      int64 // the value is stated in these units: 1, 1<<20 (MiB), 1e9 (s), ...
	add       int64 // stated as value/unit + add ("a 65th" for a cap of 64); %s in the phrase writes 1,000s
	phrase    string
}

const (
	kiB = 1 << 10
	miB = 1 << 20
	ms  = int64(1e6)
	sec = int64(1e9)
	day = 24 * 3600 * sec
)

var docFacts = []docFact{
	{dir: "internal/cp/live", name: "SocketsPerSession", phrase: "(%v sockets per session)"},
	{dir: "internal/cp/live", name: "MessagesPerMinute", phrase: "over %s messages a minute; or"},
	{dir: "internal/cp/live", name: "LockPlaceWait", unit: sec, phrase: "or %v s after hello_ack"},
	{dir: "internal/cp/store", name: "MaxLockCopy", unit: miB, phrase: "%v MiB of one lock"},
	{dir: "internal/cp/store", name: "LockTurnWait", unit: sec, phrase: "or has waited %v s for"},
	{dir: "internal/cp/live", name: "LockPartsPerMachine", phrase: "and %v `lock.changes` a minute from a machine"},
	{dir: "internal/cp/live", name: "LockPartsPerUser", phrase: "a minute from a machine, %v from an account's machines"},
	{dir: "internal/cp/live", name: "MessagesPerMinute", phrase: "over %s messages a minute besides"},
	{dir: "internal/protocol/wire", name: "SignalBytes", phrase: "of at most %s bytes each"},
	{dir: "internal/protocol/wire", name: "MaxICEPerCID", phrase: "Receivers accept at most %v per `cid`"},
	{dir: "internal/cp/live", name: "MaxCandidateBytes", phrase: "of at most %v bytes; what"},
	{dir: "internal/protocol/wire", name: "MaxICEPerCID", phrase: "up to %v candidates each way"},
	{dir: "internal/cp/live", name: "RestartInFlight", unit: sec, phrase: "no restart in flight (%v s)"},
	{dir: "internal/cp/live", name: "RestartEvery", unit: sec, phrase: "none in the last %v s, on an engine session"},
	{dir: "internal/engine/host", name: "restartInFlight", unit: sec, phrase: "a second shorter (%v s,"},
	{dir: "internal/engine/host", name: "restartEvery", unit: sec, phrase: "s, %v s), so it never refuses"},
	{dir: "internal/cp/live", name: "DisconnectedEvery", unit: sec, phrase: "at most once per connection in %v s"},
	{dir: "internal/engine/host", name: "disconnectedEvery", unit: sec, phrase: "at most once per connection in %v s"},
	{dir: "internal/engine/host", name: "earlyFrameGrace", unit: ms, phrase: "is closed %v ms later"},
	{dir: "internal/engine/host", name: "earlyFrameError", phrase: "`%v`, and is closed"},
	{dir: "internal/engine/session", name: "MaxStreams", phrase: "a connection at most %v open streams"},
	{dir: "internal/engine/session", name: "MaxQueuedBytes", unit: miB, phrase: "open streams and %v MiB received"},
	{dir: "internal/engine/protocol", name: "InitialStreamWindow", unit: miB, phrase: "(%v MiB per stream, its window)"},
	{dir: "internal/engine/session", name: "ResourceMaxStreams", phrase: "connections together %v streams"},
	{dir: "internal/engine/session", name: "ResourceMaxQueuedBytes", unit: miB, phrase: "streams and %v MiB; one host's"},
	{dir: "internal/engine/session", name: "EngineMaxStreams", phrase: "app connections %v streams"},
	{dir: "internal/engine/session", name: "EngineMaxQueuedBytes", unit: miB, phrase: "while they hold %v MiB"},
	{dir: "internal/engine/session", name: "EngineHardQueuedBytes", unit: miB, phrase: "past %v MiB a frame"},
	{dir: "internal/engine/session", name: "StreamFloorBytes", unit: kiB, phrase: "holding under %v KiB"},
	{dir: "internal/engine/session", name: "BusyCode", phrase: "`{code: \"%v\""},
	{dir: "internal/engine/session", name: "BusyMessage", phrase: "message: \"%v\"}` before admission"},
	{dir: "internal/engine/session", name: "GuestAppMaxStreams", phrase: "all guests of an app at most %v of its"},
	{dir: "internal/engine/session", name: "ResourceMaxStreams", phrase: "at most 96 of its %v streams"},
	{dir: "internal/engine/session", name: "GuestPersonMaxStreams", phrase: "one guest at most %v on one app"},
	{dir: "internal/engine/session", name: "GuestEngineMaxStreams", phrase: "guests on one engine at most %v of its"},
	{dir: "internal/engine/session", name: "EngineMaxStreams", phrase: "at most 256 of its %v, and"},
	{dir: "internal/engine/session", name: "GuestEngineMaxQueuedBytes", unit: miB, phrase: "while guests hold %v MiB"},
	{dir: "internal/engine/session", name: "OneMachineServiceMaxQueuedBytes", unit: miB, phrase: "for a service by %v MiB from one machine"},
	{dir: "internal/engine/session", name: "ResourceMaxQueuedBytes", unit: miB, phrase: "by %v MiB from all the machines"},
	{dir: "internal/engine/session", name: "MachineMaxStreams", phrase: "machines together hold at most %v streams"},
	{dir: "internal/engine/session", name: "MachineMaxQueuedBytes", unit: miB, phrase: "on one machine, and %v MiB of what waits"},
	{dir: "internal/engine/session", name: "OneMachineMaxStreams", phrase: "One machine holds at most %v of those streams"},
	{dir: "internal/engine/session", name: "OneMachineMaxQueuedBytes", unit: miB, phrase: "streams and %v MiB of what waits, over all services"},
	{dir: "internal/engine/host", name: "maxListConns", phrase: "at most %v such connections"},
	{dir: "internal/engine/host", name: "maxConns", phrase: "of the %v it has open or pending"},
	{dir: "internal/engine/host", name: "tagStdin", phrase: "| %v stdin |"},
	{dir: "internal/engine/host", name: "tagStdout", phrase: "| %v stdout |"},
	{dir: "internal/engine/host", name: "tagResize", phrase: "| %v resize |"},
	{dir: "internal/engine/host", name: "tagScroll", phrase: "| %v scroll |"},
	{dir: "internal/engine/host", name: "tagScroll", phrase: "`\"scroll\":true` tag %v"},
	{dir: "internal/engine/host", name: "minTermCells", phrase: "(clamped to %v..1000)"},
	{dir: "internal/engine/host", name: "maxTermCells", phrase: "(clamped to 2..%v)"},
	{dir: "internal/protocol", name: "MaxShareLifetime", unit: day, phrase: "`not_after` at most %v days"},
	{dir: "internal/cp/server", name: "UserHeader", phrase: "the header `%v: <user id>`"},
	{dir: "internal/cp/live", name: "TabNonceTTL", unit: sec, phrase: "good %v s at its own host"},
	{dir: "internal/cp/live", name: "TabRequestsPerAddr", phrase: "%v requests a minute per client address"},
	{dir: "internal/cp/live", name: "TabRequestsPerWide", phrase: "and %v per wider network"},
	{dir: "internal/cp/live", name: "TabRateKeys", phrase: "Each table holds %s keys"},
	{dir: "internal/cp/live", name: "TabRequestsOverflow", phrase: "share %s a minute"},
	{dir: "internal/cp/live", name: "TabSpentPerNetwork", phrase: "%v live nonces per wider network"},
	{dir: "internal/cp/live", name: "TabReadsPerSession", phrase: "%v reads a minute per tab session"},
	{dir: "internal/cp/live", name: "TabReadsPerToken", phrase: "%v per read token"},
	{dir: "internal/cp/live", name: "TabCodesPerUser", phrase: "%v codes per user at once"},
	{dir: "internal/cp/live", name: "TabTokensPerSession", phrase: "%v live read tokens per tab session"},
	{dir: "internal/cp/store", name: "TabsPerSession", phrase: "%v tab sessions per sign-in"},
	{dir: "internal/cp/store", name: "TabsPerSession", add: 1, phrase: "(a %vth ends the least recently used"},
	{dir: "internal/cp/store", name: "TabsPerSession", add: 1, phrase: "or a %vth tab session"},
	{dir: "internal/cp/live", name: "TabSocketAuth", unit: sec, phrase: "`tab.auth` within %v s"},
	{dir: "internal/cp/live", name: "TabSocketsPerTab", phrase: "past %v sockets of one tab session"},
	{dir: "internal/cp/live", name: "TabSocketsPerSignIn", phrase: "or %v of one sign-in's"},
	{dir: "internal/cp/live", name: "TabHandshakesPerAddr", phrase: "while %v sockets of the address"},
	{dir: "internal/cp/live", name: "TabHandshakesPerWide", phrase: "(%v of its network)"},
	{dir: "internal/cp/live", name: "TabHandshakes", phrase: "while %s in all do"},
	{dir: "internal/cp/store", name: "TabRetention", unit: day, phrase: "kept %v days"},
}

func TestCatalogueStatesTheCode(t *testing.T) {
	doc := normalize(string(Catalogue()))
	pkgs := map[string]map[string]ast.Expr{}
	for _, f := range docFacts {
		if pkgs[f.dir] == nil {
			pkgs[f.dir] = constExprs(t, filepath.Join(root, f.dir))
		}
		v := evalConst(t, pkgs[f.dir], f.dir, f.name)
		var stated any
		if v.Kind() == constant.String {
			stated = constant.StringVal(v)
		} else {
			n, ok := constant.Int64Val(v)
			unit := max(f.unit, 1)
			if !ok || n%unit != 0 {
				t.Errorf("%s.%s = %v is not a whole number of the units the catalogue states", f.dir, f.name, v)
				continue
			}
			n = n/unit + f.add
			if strings.Contains(f.phrase, "%s") {
				stated = thousands(n)
			} else {
				stated = n
			}
		}
		if want := normalize(fmt.Sprintf(f.phrase, stated)); !strings.Contains(doc, want) {
			t.Errorf("the catalogue does not say %q (%s.%s); change catalogue.go or the code so they agree", want, f.dir, f.name)
		}
	}
}

func TestCloseCodesMatchSchema(t *testing.T) {
	m, _ := theSchema.channels[ChanControl].Message("disconnect")
	var want []int
	for _, e := range m.Fields[0].Spec.Enum {
		n, _ := strconv.Atoi(string(e))
		want = append(want, n)
	}
	var got []int
	for _, c := range ControlCloses {
		got = append(got, c.Code)
	}
	if m.Fields[0].Name != "code" || !slices.Equal(got, want) {
		t.Fatalf("the catalogue's control close codes %v, the schema's disconnect codes %v", got, want)
	}
}

// A Go identifier the prose names must exist, or the reader is sent to nothing.
func TestCatalogueNamesExist(t *testing.T) {
	exprs := constExprs(t, ".")
	funcs := map[string]bool{}
	fset := token.NewFileSet()
	files, _ := filepath.Glob("*.go")
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range f.Decls {
			if fd, ok := d.(*ast.FuncDecl); ok && fd.Recv == nil {
				funcs[fd.Name.Name] = true
			}
		}
	}
	for _, m := range regexp.MustCompile("`wire\\.([A-Za-z]+)`").FindAllStringSubmatch(string(Catalogue()), -1) {
		if _, ok := exprs[m[1]]; !ok && !funcs[m[1]] {
			t.Errorf("the catalogue names wire.%s, which the package does not declare", m[1])
		}
	}
	js, err := os.ReadFile(filepath.Join(root, "internal/control/web/lem-wire.js"))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range regexp.MustCompile("`([A-Za-z]+)` in `lem-wire\\.js`").FindAllStringSubmatch(string(Catalogue()), -1) {
		if !strings.Contains(string(js), "export function "+m[1]+"(") {
			t.Errorf("the catalogue names %s in lem-wire.js, which does not export it", m[1])
		}
	}
}

func normalize(s string) string { return strings.Join(strings.Fields(s), " ") }

func thousands(n int64) string {
	s := strconv.FormatInt(n, 10)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}

// Constant and variable initialisers of one package's non-test files, by name.
func constExprs(t *testing.T, dir string) map[string]ast.Expr {
	t.Helper()
	fset := token.NewFileSet()
	files, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no Go files in %s", dir)
	}
	out := map[string]ast.Expr{}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range f.Decls {
			g, ok := d.(*ast.GenDecl)
			if !ok || (g.Tok != token.CONST && g.Tok != token.VAR) {
				continue
			}
			for _, sp := range g.Specs {
				vs := sp.(*ast.ValueSpec)
				for i, n := range vs.Names {
					if i < len(vs.Values) {
						out[n.Name] = vs.Values[i]
					}
				}
			}
		}
	}
	return out
}

var timeUnits = map[string]int64{"Nanosecond": 1, "Microsecond": 1e3, "Millisecond": 1e6, "Second": 1e9, "Minute": 60e9, "Hour": 3600e9}

func evalConst(t *testing.T, exprs map[string]ast.Expr, dir, name string) constant.Value {
	t.Helper()
	e, ok := exprs[name]
	if !ok {
		t.Fatalf("%s declares no %s: the catalogue states its value", dir, name)
	}
	var eval func(ast.Expr) constant.Value
	eval = func(e ast.Expr) constant.Value {
		switch e := e.(type) {
		case *ast.BasicLit:
			return constant.MakeFromLiteral(e.Value, e.Kind, 0)
		case *ast.ParenExpr:
			return eval(e.X)
		case *ast.Ident:
			return evalConst(t, exprs, dir, e.Name)
		case *ast.SelectorExpr:
			if x, ok := e.X.(*ast.Ident); ok && x.Name == "time" {
				if u, ok := timeUnits[e.Sel.Name]; ok {
					return constant.MakeInt64(u)
				}
			}
		case *ast.UnaryExpr:
			return constant.UnaryOp(e.Op, eval(e.X), 0)
		case *ast.BinaryExpr:
			if e.Op == token.SHL || e.Op == token.SHR {
				n, _ := constant.Uint64Val(eval(e.Y))
				return constant.Shift(eval(e.X), e.Op, uint(n))
			}
			return constant.BinaryOp(eval(e.X), e.Op, eval(e.Y))
		case *ast.CallExpr:
			// A conversion such as int64(...) or []byte(`...`).
			if len(e.Args) == 1 {
				return eval(e.Args[0])
			}
		}
		t.Fatalf("%s.%s: cannot evaluate %T", dir, name, e)
		return nil
	}
	return eval(e)
}
