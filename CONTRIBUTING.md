# Contributing to Lem

Thank you for your interest in contributing to Lem! We welcome contributions from the community.

## 📜 License

Lem is licensed under the GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later).

By contributing to this project, you agree that your contributions will be licensed under the same AGPL-3.0-or-later license.

## 🔏 Developer Certificate of Origin (DCO)

To ensure that all contributions are properly licensed, we use the Developer Certificate of Origin (DCO). This is a lightweight way for contributors to certify that they have the right to submit their code.

### What is DCO?

By signing off on your commits, you certify that you wrote the code or have the right to submit it under the project's license. The full DCO text is available at https://developercertificate.org/

### How to Sign Off

Add a `Signed-off-by` line to your commit messages:

```
git commit -s -m "Add new feature"
```

This adds a sign-off line that looks like:

```
Signed-off-by: Your Name <your.email@example.com>
```

**Important:** The name and email must match the commit's own author identity.

This is enforced by the `dco` CI check, which compares every non-merge commit's
`Signed-off-by:` line against that commit's author name and email (ignoring
case and surrounding whitespace). A syntactically valid sign-off belonging to
*someone else* is rejected. Using `git commit -s` derives the line from your
git config, so it matches automatically.

If a commit is rejected because the author identity itself is wrong, fix your
config and amend:

```bash
git config user.name "Your Name"
git config user.email "your.email@example.com"
git commit --amend --reset-author -s
```

### Configure Git

Make sure your git config is set correctly:

```bash
git config --global user.name "Your Name"
git config --global user.email "your.email@example.com"
```

### Amending Past Commits

If you forgot to sign off on previous commits:

```bash
# For the last commit
git commit --amend --signoff

# For multiple commits (rebase and sign off each)
git rebase -i HEAD~3  # Replace 3 with number of commits
# Mark commits as 'edit', then for each:
git commit --amend --signoff
git rebase --continue
```

## 🚀 Getting Started

> **Status: pre-release alpha.** There is no installer and nothing is deployed. The code runs
> only inside this repository's container harnesses.

### Prerequisites

- **Docker** with Compose and buildx. Everything builds and runs in containers.
- **Git** with DCO sign-off configured.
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
docker build -f web/dashboard/Dockerfile -t lem-dashboard:local . \
  && docker run --rm --network none lem-dashboard:local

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

3. **Sign off your commits**

```bash
git commit -s -m "feat: add new feature"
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
- All commits must be signed off (DCO)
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
