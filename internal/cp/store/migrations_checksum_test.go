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

package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

// shippedChecksums is the checksum, sha256(name + "\x00" + sql), that every
// database holds in schema_migrations for each migration, as the step's text
// was when it first shipped. It is the independent copy of the shipped value
// each migration carries: an entry is added with its migration and never
// edited.
var shippedChecksums = map[int]string{
	1:  "3102034511630e43018994d8b13ed082d2b69ac6094c3d7c724026320a26676e",
	2:  "b6d496e223634b44f3330fb8384ab15e936e4878b965900f04bada015396c095",
	3:  "615df7baa3f68404e7ef0c7b4357b4407a10a75b1b075f73885a73b2c5beaa1d",
	4:  "b839a0d500c41e35c5750e90ef4d06d43db14e6d92b070fa6723ad582c829647",
	5:  "de06d0834eb8dc6a4b55b76502478b903a02c0c68842413cb4a83841c97f4e1b",
	6:  "638229a47607d31a3fe2fe01526020e30dedb1b22b59ca23ca179bf01b96a3d9",
	7:  "4ea32f66b98135fff96862d82e70483ff0ddbd5f2aa409cdd473e9ddfa1ceaed",
	8:  "0ab3d1c34d6cc2467728514cbc5ccceb01f1f78102fc7fc6ba7b9af2e774bb30",
	9:  "4f5f5f2cfe22b8bc521641d634cb1250f01d76ffdfcdaad640a12ac43d5960b4",
	10: "ac270d803d0ab3f1d6e668c6ba8cd91fdc0d9a82424655b0e0469b6a14d1b360",
	11: "bf7d16ebb393dd2c8b35bd2bc8103dc40c7871ecba84d575c03222d91059e182",
	12: "625fbc8e54fb8ed74a0dff49a26fd2d7bf74f7355c4aae0d6e72c2c24b9ca6cf",
	13: "53258596c19f0ba508791697ddb3dda9954a03567f86d7dd24ce1e8f73328ac7",
	14: "0e6404cffe215e06410750a4d77292e92b954a47905cc1df04e691c91cbf7519",
	15: "5cf2c97c623ba9aa27fecaeff03cee9f62c2501c1d3cd8ffb573debd13f8bfec",
	16: "304bb956ebb71e8c9dd256cb0e1e2aa3041cca502bc9b3b2fafa50a8abd194fc",
	17: "8088f9d0982198e5b76f42bfde2b48dc161d0f4ef184811dd2751362ff5a0e7a",
	18: "9b31ef892fc6f842227fcbf369e3faf55997df84ea8640f1776bef8f46c7ae9d",
}

// statementPins is, per migration, the sha256 of its SQL with comments and
// insignificant whitespace removed (sqlStatements): what the step does, as it
// shipped. An entry is added with its migration and never edited.
var statementPins = map[int]string{
	1:  "fffdda71b83837b3c751a1678c50eed7abc2befbf094fd41b94dbd5d6113a711",
	2:  "3ad3c8f5a9bc91d81ab8fa853c2235f76d4e297c9db4b2a5643269aaef7d360e",
	3:  "12c9e56abc1cd38fc3d1ba9686a507272392983e2edc6db478caaa5fa150ef8d",
	4:  "26c4b1ee263be890a582c8906fecec9f943a63ed4623b4f8821e2d6d610f9c6a",
	5:  "f25e7523fc3698de46d69a26ddf826608313d9da1c706cd32f9b83c5e0de6321",
	6:  "ae482550ab5a61a036063d12fed84fdd4c0acc0c5a8dc8e7bc5072e05e257207",
	7:  "54874a459b06708769ecb638d7eae881f229b3b1096efdedfdabe8f8804d4e83",
	8:  "3d1cfd5c06c48b9458f41b8cd44321ab1e2dcbdd15a1b9cec40cec6beae5d344",
	9:  "a1619ee1330ad0dbf88fbfb4f1c87597d70fcc0239867f29476630654c6d5096",
	10: "3964e72051b999ffbd4f44517ba88660483288d8f97a7c12a45c1452600f792f",
	11: "258fccab7d31024648dd2003fb5e293b3165f87226f80ef823eb1e285aa304f5",
	12: "cea8178008723d8b3867796e8f4c8a99af62216205248cc800f5e20ff8b72895",
	13: "d764f6bd6903c92a50f1cdf7b070ea0700b697912c080e5bfd343bde7323c8e9",
	14: "cd7f70df396ef638fcf984cce7b76d3dff07915582ce4a75ecf3680d3918a642",
	15: "7d3409e4ccfc56c3d2cfb501c91a1e568d665dedda92b3c093b9b8cc01dba946",
	16: "0b1fdd8730e10b4b0e2169b29ae8b31c989f558de92cc9ae7c15d37e86aea0ad",
	17: "ad70f1cab217be71011f5725c843c6595cbd412010adbeec6481c48ac9c6d7af",
	18: "c568048b669fbba623236c8233172b3940911fd8ab96565c1e2f7112eb60164e",
}

// sqlStatements is sql without its comments and with every run of
// whitespace outside a literal made one space, trimmed. It reads SQLite's
// lexical rules: a -- comment runs to the end of its line, a /* comment to
// its */ (or to the end); neither begins inside a 'string', a "quoted",
// `quoted` or [bracketed] identifier, where a doubled quote is the quote
// itself. A comment counts as whitespace, as it does to SQLite.
func sqlStatements(sql string) string {
	var b strings.Builder
	space := false
	emit := func(s string) {
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteString(s)
	}
	for i := 0; i < len(sql); {
		c := sql[i]
		switch {
		case c == '\'' || c == '"' || c == '`' || c == '[':
			closer := c
			if c == '[' {
				closer = ']'
			}
			j := i + 1
			for j < len(sql) {
				if sql[j] != closer {
					j++
					continue
				}
				// A doubled quote is one quote inside the literal; brackets
				// have no escape.
				if c != '[' && j+1 < len(sql) && sql[j+1] == closer {
					j += 2
					continue
				}
				j++
				break
			}
			emit(sql[i:j])
			i = j
		case c == '-' && i+1 < len(sql) && sql[i+1] == '-':
			j := strings.IndexByte(sql[i:], '\n')
			if j < 0 {
				j = len(sql) - i
			}
			i += j
			space = true
		case c == '/' && i+1 < len(sql) && sql[i+1] == '*':
			j := strings.Index(sql[i+2:], "*/")
			if j < 0 {
				i = len(sql)
			} else {
				i += 2 + j + 2
			}
			space = true
		case c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v':
			i++
			space = true
		default:
			emit(sql[i : i+1])
			i++
		}
	}
	return b.String()
}

func statementHash(m migration) string {
	h := sha256.Sum256([]byte(sqlStatements(m.sql)))
	return hex.EncodeToString(h[:])
}

func TestSQLStatements(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"SELECT 1 -- a comment\nFROM t", "SELECT 1 FROM t"},
		{"SELECT '--not a comment' -- a comment\nFROM t", "SELECT '--not a comment' FROM t"},
		{"SELECT '/* not a comment */' FROM t", "SELECT '/* not a comment */' FROM t"},
		{"SELECT \"a--b\", [c--d], `e/*f`, x FROM t", "SELECT \"a--b\", [c--d], `e/*f`, x FROM t"},
		{"SELECT 'it''s -- here' /* block -- ' */ , 1", "SELECT 'it''s -- here' , 1"},
		{"SELECT \"q\"\"--\" FROM t", "SELECT \"q\"\"--\" FROM t"},
		{"-- an ' unbalanced quote in a comment\nSELECT 'x'", "SELECT 'x'"},
		{"/* a \" quote */ SELECT 1", "SELECT 1"},
		{"SELECT 1 /* unterminated", "SELECT 1"},
		{"SELECT 1 -- no newline", "SELECT 1"},
		{"a/*x*/b", "a b"},
		{"SELECT 5-1, 6/2", "SELECT 5-1, 6/2"},
		{"SELECT 5--1", "SELECT 5"},
		{"  CREATE\tTABLE\r\n\n  t (x)  ;\n", "CREATE TABLE t (x) ;"},
		{"SELECT '  two  spaces\n kept '", "SELECT '  two  spaces\n kept '"},
		{"SELECT 'unterminated -- string", "SELECT 'unterminated -- string"},
	} {
		if got := sqlStatements(c.in); got != c.want {
			t.Errorf("sqlStatements(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	// A reworded comment or a reflow leaves the statements' hash alone; a
	// changed default, a word inside a literal or a removed statement moves it.
	base := migration{sql: "-- why\nALTER TABLE t ADD COLUMN c INTEGER NOT NULL DEFAULT 0;\nUPDATE t SET c = 1 WHERE k = 'a--b';\n"}
	same := migration{sql: "-- why, reworded\n-- over two lines\nALTER TABLE t ADD COLUMN c INTEGER\n\tNOT NULL DEFAULT 0; /* note */\nUPDATE t SET c = 1 WHERE k = 'a--b';"}
	if statementHash(base) != statementHash(same) {
		t.Errorf("a comment and whitespace change moved the hash: %q vs %q", sqlStatements(base.sql), sqlStatements(same.sql))
	}
	for _, changed := range []string{
		strings.Replace(base.sql, "DEFAULT 0", "DEFAULT 1", 1),
		strings.Replace(base.sql, "'a--b'", "'a-- b'", 1),
		strings.Replace(base.sql, "UPDATE t SET c = 1 WHERE k = 'a--b';\n", "", 1),
		strings.Replace(base.sql, "\nUPDATE", "\n-- UPDATE", 1),
	} {
		if statementHash(base) == statementHash(migration{sql: changed}) {
			t.Errorf("a statement change kept the hash: %q", changed)
		}
	}
}

// Every migration carries both pins, and both hold:
//   - the checksum a database records for it (checksum: its shipped value) is
//     the one every database already holds (shippedChecksums), so a database
//     made by any build opens with this one, and the reverse;
//   - its statements, comments and whitespace aside, are those it shipped
//     with (statementPins): an applied migration's statements never change.
//
// A migration without both pins fails here: the PR that adds a migration adds
// them.
func TestMigrationsPinned(t *testing.T) {
	byVersion := make(map[int]migration, len(migrations))
	for _, m := range migrations {
		byVersion[m.version] = m
		if _, ok := shippedChecksums[m.version]; !ok {
			t.Errorf("migration %d (%q) has no entry in shippedChecksums: add %s with it",
				m.version, m.name, hex.EncodeToString(textChecksum(m)))
		}
		if _, ok := statementPins[m.version]; !ok {
			t.Errorf("migration %d (%q) has no entry in statementPins: add %s with it",
				m.version, m.name, statementHash(m))
		}
	}
	for v, want := range shippedChecksums {
		m, ok := byVersion[v]
		if !ok {
			t.Errorf("shipped migration %d is missing: applied migrations are never removed", v)
			continue
		}
		if got := hex.EncodeToString(checksum(m)); got != want {
			if m.shipped == "" {
				t.Errorf("migration %d (%q) has no shipped value and its text now hashes to %s, not %s: "+
					"every database holds %s for it. To reword its comments, give it shipped: %q.",
					v, m.name, got, want, want, want)
				continue
			}
			t.Errorf("migration %d (%q) records checksum %s, want %s: every database holds %s for it "+
				"and would refuse this binary (ErrSchemaHistory). Its shipped value is never edited.",
				v, m.name, got, want, want)
		}
	}
	for v, want := range statementPins {
		m, ok := byVersion[v]
		if !ok {
			t.Errorf("pinned migration %d is missing: applied migrations are never removed", v)
			continue
		}
		if got := statementHash(m); got != want {
			t.Errorf("migration %d (%q) statements hash to %s, want %s: an applied migration's "+
				"statements are never edited, only its comments. Restore them and make the change "+
				"a NEW migration. Statements now: %s", v, m.name, got, want, sqlStatements(m.sql))
		}
	}
}

// A new database records, for every shipped migration, exactly the checksum
// databases made by earlier builds hold: an earlier build opening a database
// this build made finds the history it expects, and this build opening one
// an earlier build made finds its own.
func TestNewDatabaseRecordsShippedChecksums(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.SQL().QueryContext(ctx, `SELECT version, checksum FROM schema_migrations ORDER BY version`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	got := map[int]string{}
	for rows.Next() {
		var v int
		var sum []byte
		if err := rows.Scan(&v, &sum); err != nil {
			t.Fatal(err)
		}
		got[v] = hex.EncodeToString(sum)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	for v, want := range shippedChecksums {
		if got[v] != want {
			t.Errorf("version %d: new database records %q, every earlier database holds %s", v, got[v], want)
		}
	}
	if len(got) != len(migrations) {
		t.Errorf("new database records %d migrations, the code holds %d", len(got), len(migrations))
	}
}

// Open refuses a database whose recorded checksum for a step differs from
// the step's shipped one (for a step that carries one, its text's hash is
// refused too), and opens it again once it holds the shipped one.
func TestOpenRefusesForeignChecksum(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	set := func(v int, sum []byte) {
		t.Helper()
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.SQL().ExecContext(ctx, `UPDATE schema_migrations SET checksum = ? WHERE version = ?`, sum, v); err != nil {
			t.Fatal(err)
		}
	}
	foreign := sha256.Sum256([]byte("a history no build shipped"))
	set(3, foreign[:])
	if db, err := Open(ctx, path); !errors.Is(err, ErrSchemaHistory) {
		if err == nil {
			db.Close()
		}
		t.Fatalf("Open with a foreign checksum for version 3: %v, want ErrSchemaHistory", err)
	}
	// Restore the shipped checksum by hand: Open itself would refuse.
	raw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	shipped, _ := hex.DecodeString(shippedChecksums[3])
	if _, err := raw.ExecContext(ctx, `UPDATE schema_migrations SET checksum = ? WHERE version = 3`, shipped); err != nil {
		t.Fatal(err)
	}
	raw.Close()
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open with the shipped checksums: %v", err)
	}
	db.Close()
}
