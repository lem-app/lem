# Lem's design system

What Lem looks like, in one place: colors, typeface, brand files and components. The products take
from here, and nothing here imports from them. This page is for people and coding agents alike: where
the system sits, how to tell what in the product is made of it, and how to change it.

- [Where it sits](#where-it-sits)
- [Read a feature](#read-a-feature)
- [What is not in it](#what-is-not-in-it)
- [Change it](#change-it)
- [Use it](#use-it)

## Where it sits

```text
web/design-system/     what Lem looks like
  tokens.css             colors and font stacks
  theme.css              the same, as Tailwind's names, and the page's base styles
  fonts.css  fonts/      Instrument Sans
  brand/                 the logo and the icons
  react/                 the components
  catalog/               every component, live (Storybook)
  test/                  how the components behave, and what the package promises
web/dashboard/         what Lem does: pages, dialogs and rows, made of the above
internal/              pages the control plane and the terminal serve, with no build and no React
```

A value reaches each surface in its own way:

| Surface                          | Its code                                                 | How the design system reaches it                                              |
| -------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Dashboard, and its admin pages   | `web/dashboard/src/`                                     | Imports it                                                                    |
| An app or terminal's own tab     | `web/dashboard/src/tab/`                                 | Imports it, but for the typeface: the page may load no font                   |
| Agent view                       | `internal/control/web/agent.css`, `agent-*.js` beside it | Its light look copies the tokens. Buttons, cards, reds and greens are its own |
| Terminal                         | `internal/control/web/term.css`                          | Not at all: the user chooses its theme, and its controls have their own grays |
| Where a sign-in ends in an error | `internal/cp/auth/outcome.go`                            | Colors and logo are copies                                                    |
| The website                      | A repository of its own                                  | Imports the colors, logo and icons, at a [pinned commit](#use-it)             |

So a new color in `tokens.css` is in the dashboard at once, and a change to `react/button.tsx`
never reaches the Agent view. A copy that no longer matches fails the dashboard's check, which names
the file. The sign-in page itself is the dashboard's.

The website takes a change when its pin moves to a newer commit. Its typeface, ABC Favorit, and its
buttons are its own.

## Read a feature

A screen is made of up to four things. Its imports and classes say which:

| In the code                                               | It is                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------- |
| `@lem/design-system/react/...`                            | A component of the design system                              |
| `bg-surface`, `text-muted-foreground`, `var(--color-...)` | A token                                                       |
| `@/components/...`                                        | The dashboard's own: it knows of machines, sessions, accounts |
| `bg-amber-50`, `text-[#1f1f1f]`                           | A color from outside the tokens                               |

Take renaming a machine, in
[`RenameDialog.tsx`](../dashboard/src/components/dialogs/RenameDialog.tsx). The dialog, field, error
and buttons are the design system's. Which names are allowed, what the text says and how it is saved
are the dashboard's. To round every dialog's corners, edit `react/dialog.tsx`; to reword this one,
edit `RenameDialog.tsx`.

A class that looks like a token's, but that `theme.css` does not name, does nothing.

To ask it of any part of the product:

```bash
# What does this feature take from the design system? Ask its '@/components/' imports too.
git grep -n '@lem/design-system' -- web/dashboard/src/components/dialogs/RenameDialog.tsx

# Who uses this component, so who does a change to it reach?
git grep -l 'design-system/react/switch' -- web/dashboard/src

# Where is this token used?
git grep -nE -e '-brand\b' -- web/dashboard/src web/design-system

# Which colors are not tokens?
git grep -nE -e '-(red|amber|green|emerald|sky)-[0-9]+|-(white|black)\b|\[#' -- web/dashboard/src web/design-system/react
```

## What is not in it

- **Status colors are not tokens.** Success, warning and error are Tailwind's green, amber and red,
  written out in `react/` and in the dashboard. A new amber is a change in both, and not every amber
  is a warning: it also says that an agent needs you, that something is new, and that a machine is
  connecting. Blue says that an agent is at work.
- **Size, space and corners are Tailwind's own scale,** with no token of ours.
- **There is no dark theme.** The Agent view's dark look is its own, in `agent.css`.
- **The dashboard repeats some small parts by hand,** such as a spinner with a line of text (`Busy`).
  They are candidates to move here.

## Change it

You need Git and Docker. [CONTRIBUTING.md](../../CONTRIBUTING.md) has the setup, and nothing of the
repository runs on your machine outside a container.

**1. Choose where the change goes.**

| You want to change                        | Edit                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A color or font stack everywhere          | Its line in `tokens.css`, the copies the check names, and the browser tests that expect it       |
| A color the system has no name for        | A new line in `tokens.css`, and its name in `theme.css`                                          |
| How a component looks or behaves          | Its file in `react/`                                                                             |
| A choice a component offers, as a variant | The same file, and its story in `catalog/stories/`                                               |
| A new component                           | A file in `react/`, its line in `exports` of `package.json`, a story, and a test of what it does |
| The Agent view, or a sign-in's error page | Its own file, in the table above                                                                 |
| One screen                                | That screen, in its application                                                                  |

A component belongs here once it knows nothing of machines, sessions or accounts, and more than one
place needs it. Look for a variant that already does it before you add one, and use a new component
wherever the dashboard had its own. Two tokens can hold the same value and mean different things:
change the one whose name says what you mean.

**2. See it as you edit.** The catalog shows every component as it is shipped. From the root of the
repository:

```bash
docker compose -f web/design-system/compose.yaml up --build --watch
```

It is on <http://localhost:6006>, and follows your edits.

**3. See it in the product.** This photographs the product's own screens. Run it before the change,
and again after it with another folder:

```bash
RT_PREVIEW_OUT=/tmp/before scripts/preview.sh screens -g 'sign-in page'
```

`-g` takes words from a test's name in `web/tests-runtime/tests/specs/screens*.spec.ts`. A spinner or a
clock differs from one run to the next by itself.

**4. Check it.** `scripts/dev.sh` checks the files you changed. `scripts/gate.sh --dry-run` says what
the pull request will have to pass, and which files an independent review reads: a new component is
one, as it changes `package.json`.

**5. Open a pull request** titled `design-system: what changed`, with the pictures of before and after
and what the change reaches. A token reaches everything, so its pull request is about the token
alone. A maintainer reviews and lands it; your first one also asks you to sign the
[CLA](../../CONTRIBUTING.md#contributor-license-agreement).

Three things hold a component back that a design tool will not show:

- **No library that writes `<style>` elements or `style` attributes.** The pages' security policy
  refuses them, which is why the dialog, menu, popover and tooltip are our own and not Radix's.
  React's `style` prop is fine.
- **The orange is never small text on cream.** It has too little contrast.
- **A field's text is 16 px on a phone.** Below that, iOS zooms into the page.

### With a coding agent

Have it read this page and [AGENTS.md](../../AGENTS.md) first. Before it edits, ask it to say which row
of the table in step 1 the change is, and which screens it reaches. Some things to ask it:

- "Which parts of the Activity dialog are the design system's, and which are its own?"
- "I want warnings to feel calmer. Show me every place that draws one, and where each color is set."
- "This screen has a button that matches none of our variants. Should it use one, or is one missing?"
- "Make cards less round. Show me the catalog and three screens before and after."

## Use it

| Import                 | What it is                                                                | Needs                                          |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------------------------------- |
| `tokens.css`           | Colors and font stacks, as CSS custom properties                          | nothing                                        |
| `fonts.css`, `fonts/*` | Instrument Sans, and its license                                          | nothing                                        |
| `brand/*`              | The logo and the icons                                                    | nothing                                        |
| `theme.css`            | The tokens as Tailwind's names (`bg-surface`), and the page's base styles | Tailwind 4                                     |
| `react/*`              | The components, one import each                                           | React 19, `theme.css`, `@phosphor-icons/react` |

There is no build step: the package is its sources, and your bundler compiles them.

In this repository, add `"@lem/design-system": "workspace:*"` to the package's dependencies. From
another one, pin a commit of `main`:

```bash
pnpm add 'github:lem-app/lem#<commit>&path:/web/design-system'
```

Use pnpm 10.33.0, or 11 and later. Releases 10.33.4 to 10.34.11 leave the path out of the lockfile, and
the next clean install then unpacks this whole repository in the package's place.

An update is a new commit there, in a pull request that shows what changed.

**With Tailwind 4 and React:**

```css
@import 'tailwindcss';
@import '@lem/design-system/theme.css';
@import '@lem/design-system/fonts.css';
```

```tsx
import { Button } from '@lem/design-system/react/button';
```

**With anything else,** import `tokens.css` and `fonts.css`, and write `var(--color-brand)`. In
Tailwind 3, name the tokens you use in its configuration, so that `bg-brand/40` works too:

```js
export default {
  theme: {
    extend: {
      colors: {
        brand: 'color-mix(in srgb, var(--color-brand) calc(<alpha-value> * 100%), transparent)',
      },
    },
  },
};
```

With React 18, pnpm warns of an unmet peer: only `react/*` needs 19.
