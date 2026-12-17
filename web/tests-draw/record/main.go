// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Command record turns terminal output into the row stream's frames, as the
// machine would send them to one reader: the output is written to a screen
// and a frame taken at each cut. The renderer's tests and bench in the
// browser read the frames; xterm.js is fed the same output in the same cuts.
//
//	record <manifest.json> <in dir> <out dir>
//
// The manifest lists {name, cols, rows, cuts, every, resizes}; the output of
// a name is <in dir>/<name>.vt (or .rec), and its frames go to
// <out dir>/<name>.rows as records of: cut offset (u32), length (u32), frame.
package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

type resize struct {
	At         int `json:"at"`
	Cols, Rows int
}

type item struct {
	Name    string   `json:"name"`
	File    string   `json:"file"`
	Cols    int      `json:"cols"`
	Rows    int      `json:"rows"`
	Cuts    []int    `json:"cuts"`
	Every   int      `json:"every"`
	Resizes []resize `json:"resizes"`
}

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: record <manifest.json> <in dir> <out dir>")
		os.Exit(2)
	}
	b, err := os.ReadFile(os.Args[1])
	check(err)
	var m struct {
		Items      []item `json:"items"`
		Recordings []item `json:"recordings"`
	}
	check(json.Unmarshal(b, &m))
	check(os.MkdirAll(os.Args[3], 0o755))
	p := screen.NewPool(screen.Limits{})
	defer p.Close()
	// The fidelity corpus's sessions: a frame at each of their cuts and
	// every 4 KiB besides, so that the frames between are read too.
	for i := range m.Recordings {
		m.Recordings[i].Every = 4096
	}
	for _, it := range append(m.Items, m.Recordings...) {
		file := it.File
		if file == "" {
			file = it.Name + ".rec"
		}
		out, err := os.ReadFile(filepath.Join(os.Args[2], file))
		check(err)
		n, bytes := record(p, it, out, filepath.Join(os.Args[3], it.Name+".rows"))
		fmt.Printf("%s: %d frames, %d bytes of frames for %d bytes of output\n", it.Name, n, bytes, len(out))
	}
}

func record(p *screen.Pool, it item, out []byte, path string) (frames, size int) {
	s, err := p.New(uint16(it.Cols), uint16(it.Rows))
	check(err)
	defer s.Close()
	cuts := slices.Clone(it.Cuts)
	if it.Every > 0 {
		for c := it.Every; c < len(out); c += it.Every {
			cuts = append(cuts, c)
		}
	}
	for _, r := range it.Resizes {
		cuts = append(cuts, r.At)
	}
	cuts = append(cuts, len(out))
	slices.Sort(cuts)
	cuts = slices.Compact(cuts)
	f, err := os.Create(path)
	check(err)
	defer f.Close()
	var v screen.View
	fed := 0
	var head [8]byte
	for _, c := range cuts {
		if c > len(out) || c < fed {
			continue
		}
		s.Write(out[fed:c])
		fed = c
		for _, r := range it.Resizes {
			if r.At == c {
				check(s.Resize(uint16(r.Cols), uint16(r.Rows)))
			}
		}
		fr, _, err := s.Frame(v.Epoch, v.Seq)
		check(err)
		if fr == nil {
			continue
		}
		check(v.Apply(fr))
		binary.LittleEndian.PutUint32(head[0:], uint32(c))
		binary.LittleEndian.PutUint32(head[4:], uint32(len(fr)))
		_, err = f.Write(head[:])
		check(err)
		_, err = f.Write(fr)
		check(err)
		frames++
		size += len(fr)
	}
	return frames, size
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "record:", err)
		os.Exit(1)
	}
}
