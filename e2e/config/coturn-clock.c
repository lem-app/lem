// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// The clock e2e/config/coturn-edge.sh gives coturn. In each thread it was COTURN_CLOCK_MS into a
// second as the thread first read it, and it runs 100 ms fast and slow by turns, a second each. So a
// tick every second falls on both sides of an edge at 0, as one does by chance when a thread begins
// there, and of none at 500.
#include <stdlib.h>
#include <time.h>

time_t time(time_t *out) {
  static _Thread_local struct timespec first;
  static _Thread_local time_t second;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  if (first.tv_sec == 0) {
    struct timespec wall;
    clock_gettime(CLOCK_REALTIME, &wall);
    first = now;
    second = wall.tv_sec;
  }
  long ms = (now.tv_sec - first.tv_sec) * 1000 + (now.tv_nsec - first.tv_nsec) / 1000000;
  ms += (ms + 500) / 1000 % 2 ? 100 : -100;
  time_t read = second + (ms + atoi(getenv("COTURN_CLOCK_MS")) + 1000) / 1000;
  if (out) *out = read;
  return read;
}
