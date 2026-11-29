# Contributing to Lem

Thank you for your interest in contributing to Lem! We welcome contributions from the community.

## 📜 License

Lem is licensed under the GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later).

By contributing to this project, you agree that your contributions will be licensed under the same AGPL-3.0-or-later license.

Lem is pre-release and has not yet accepted outside code. Before the first outside contribution is merged, the project will decide how contributions are licensed (a sign-off or a contributor agreement); if you plan a substantial contribution, please open an issue first.

## 🚀 Getting Started

> **Status: pre-release alpha.** There is no installer and nothing is deployed. The code runs
> only inside this repository's container harnesses.

### Prerequisites

- **Docker** with Compose and buildx. Everything builds and runs in containers.
- **Git**.
- Free disk for the harness images and build cache; see [`e2e/README.md`](./e2e/README.md) for how much.

You do not need Go, Node or pnpm on your machine, and the project rule is that the code is not
built or run on the host.

### Development Setup

```bash
git clone https://github.com/YOUR-USERNAME/lem.git
cd lem
scripts/go-test.sh        # proves the toolchain works: Go build, vet and tests in Docker
```

Start with [`docs/reorientation/PLAN.md`](./docs/reorientation/PLAN.md) and the decisions in
[`docs/adr/`](./docs/adr/).

## 📝 Code Standards

Please read and follow [CLAUDE.md](./CLAUDE.md). In short:

- **Go** (agent, control plane): `gofmt`, `go vet` clean.
- **TypeScript** (dashboard): `pnpm` (not npm), strict mode, prettier, Tailwind + shadcn/ui.
- **Security controls**: every control has a test that fails without it.
- **Imported BitBang files** keep their MIT licence and get no AGPL header; every change to one
  is recorded in [`docs/fork/UPSTREAM.md`](./docs/fork/UPSTREAM.md) in the same commit.

### Before Submitting

These are the gates CI runs.

```bash
scripts/check-license-headers.sh
scripts/go-test.sh                  # Go: build, vet, tests (with -race where race-clean)

# Dashboard: tsc -b, eslint, prettier --check, vitest, build
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"

scripts/runtime-e2e.sh              # browser runtime against fakes
scripts/e2e.sh                      # end-to-end gate: four lanes, about 20 minutes
scripts/e2e-clean.sh                # afterwards: remove what the harnesses created
```

Run `scripts/runtime-e2e.sh` and `scripts/e2e.sh` when you changed the browser runtime, the agent
or the control plane. The end-to-end harness is the merge gate: green unit suites are not
evidence that the system works. See [`e2e/README.md`](./e2e/README.md).

## 🔄 Contribution Workflow

1. **Create a feature branch**

```bash
git checkout -b feature/your-feature-name
```

2. **Make your changes**

- Write clear, concise commit messages
- Include tests for new functionality
- Update documentation as needed
- Add SPDX license headers to new files (see existing files for format)

3. **Commit**

```bash
git commit -m "feat: add new feature"
```

4. **Push and create a pull request**

```bash
git push origin feature/your-feature-name
```

Then open a PR on GitHub with:
- Clear description of the changes
- Reference to any related issues
- Screenshots/demos if applicable

5. **PR Review Process**

- CI checks must pass (linting, type checking, tests)
- At least one maintainer approval required
- Address review feedback

## 🐛 Reporting Bugs

Use GitHub Issues to report bugs. Include:

- Lem version
- Operating system (macOS, Linux, Windows/WSL2)
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs

## 💡 Feature Requests

We welcome feature requests! Please:

- Check existing issues first to avoid duplicates
- Describe the use case and motivation
- Propose a solution if you have one in mind
- Be open to discussion and alternative approaches

## 🛡️ Security Issues

**Do not open public issues for security vulnerabilities.**

Please email blake@lem.gg with:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

We'll respond within 48 hours and work with you on a coordinated disclosure.

## 📚 Documentation

Documentation improvements are always welcome! This includes:

- Code comments and docstrings
- README updates
- Architecture documentation (docs/)
- Protocol documentation (docs/protocol/)
- Tutorials and guides

## 🎯 Good First Issues

Look for issues labeled `good-first-issue` on GitHub. These are beginner-friendly tasks that are well-scoped and don't require deep knowledge of the codebase.

## 🤝 Code of Conduct

We are committed to providing a welcoming and inclusive environment. Please:

- Be respectful and considerate
- Assume good intent
- Accept constructive criticism gracefully
- Focus on what's best for the community
- Show empathy towards others

Unacceptable behavior includes harassment, trolling, personal attacks, or discriminatory language.

## 📞 Questions?

- GitHub Discussions: For general questions and discussions
- GitHub Issues: For bug reports and feature requests
- Discord: [Coming soon]

## 🙏 Thank You!

Your contributions make Lem better for everyone. We appreciate your time and effort!
