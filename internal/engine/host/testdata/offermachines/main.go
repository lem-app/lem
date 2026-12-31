// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A program that is no test and asks for the machines' version, as the engine's own binary would be if it
// ever did. The test that builds it expects it to be refused.
package main

import (
	"fmt"
	"os"

	"github.com/lem-app/lem/internal/engine/host"
)

func main() {
	defer func() {
		if r := recover(); r != nil {
			fmt.Println("refused:", r)
			os.Exit(3)
		}
	}()
	(&host.Config{}).OfferMachines()
	fmt.Println("offered")
}
