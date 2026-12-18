// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package selfupdate

func systemdRunArgv(env map[string]string, command []string) []string {
	argv := []string{"systemd-run", "--user", "--collect", "--quiet", "--unit=" + SystemdUnit, "--description=Lem update"}
	for _, k := range EnvKeys {
		if v, ok := env[k]; ok {
			argv = append(argv, "--setenv="+k+"="+v)
		}
	}
	return append(append(argv, "--"), command...)
}
