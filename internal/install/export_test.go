// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import "context"

// SetHook's hook runs after each named step; an error stops the run there
// as a crash would.
func SetHook(in *Installer, f func(step string) error) { in.hook = f }

func Render(name string, tmpl []byte, lemBin, tmuxBin string) ([]byte, error) {
	return render(name, tmpl, renderValues{LemBin: lemBin, TmuxBin: tmuxBin})
}

func Fetch(ctx context.Context, in *Installer, version string) (string, func(), error) {
	return in.fetch(ctx, version, false)
}

func RenderPlist(name string, tmpl []byte, lemBin, tmuxBin, tmuxSock, tmuxConf, engineLog string) ([]byte, error) {
	return renderPlist(name, tmpl, plistValues{LemBin: lemBin, TmuxBin: tmuxBin, TmuxSock: tmuxSock, TmuxConf: tmuxConf, EngineLog: engineLog})
}
