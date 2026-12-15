// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A file for the recorded editor session to open: long enough to scroll,
// with a line wider than the screen and a few characters wider than a cell.
#include <stdio.h>
#include <string.h>

struct point { int x, y; };

static const char *names[] = { "alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu", "nu", "xi", "omicron", "pi", "rho", "sigma" };

static int sum(const int *v, int n) {
	int s = 0;
	for (int i = 0; i < n; i++) {
		s += v[i];
	}
	return s;
}

static void greet(const char *who) {
	printf("hello, %s\n", who);	/* 你好 🎉 */
}

int main(int argc, char **argv) {
	int v[] = { 1, 2, 3, 5, 8, 13, 21, 34 };
	struct point p = { .x = 3, .y = 4 };
	for (int i = 1; i < argc; i++) {
		greet(argv[i]);
	}
	for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) {
		if (strlen(names[i]) > 4) {
			puts(names[i]);
		}
	}
	printf("%d %d %d\n", sum(v, 8), p.x, p.y);
	switch (argc) {
	case 1:
		puts("no arguments");
		break;
	case 2:
		puts("one argument");
		break;
	default:
		puts("several arguments");
		break;
	}
	return 0;
}
