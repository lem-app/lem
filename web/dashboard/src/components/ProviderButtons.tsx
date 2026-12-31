// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, SignInIcon } from '@phosphor-icons/react';
import { useEffect, useState, type MouseEvent } from 'react';
import { cn } from '@lem/design-system/react/cn';
import type { Provider, ProviderMark } from '@/lib/config';

// Past this the navigation is taken not to be happening (blocked, or the network gave up), so
// the buttons work again rather than leave the page stuck.
export const PRESS_TIMEOUT_MS = 10_000;

// Google's standard "G", its four colours as Google publishes them; never recoloured.
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className="size-[18px]">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

// GitHub's mark in its published black, at its own proportions.
function GitHubMark() {
  return (
    <svg viewBox="0 0 98 96" aria-hidden="true" className="h-[18px] w-auto">
      <path
        fill="#24292f"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M48.854 0C21.839 0 0 22 0 49.217c0 21.756 13.993 40.172 33.405 46.69 2.427.49 3.316-1.059 3.316-2.362 0-1.141-.08-5.052-.08-9.127-13.59 2.934-16.42-5.867-16.42-5.867-2.184-5.704-5.42-7.17-5.42-7.17-4.448-3.015.324-3.015.324-3.015 4.934.326 7.523 5.052 7.523 5.052 4.367 7.496 11.404 5.378 14.235 4.074.404-3.178 1.699-5.378 3.074-6.6-10.839-1.141-22.243-5.378-22.243-24.283 0-5.378 1.94-9.778 5.014-13.2-.485-1.222-2.184-6.275.486-13.038 0 0 4.125-1.304 13.426 5.052a46.97 46.97 0 0 1 12.214-1.63c4.125 0 8.33.571 12.213 1.63 9.302-6.356 13.427-5.052 13.427-5.052 2.67 6.763.97 11.816.485 13.038 3.155 3.422 5.015 7.822 5.015 13.2 0 18.905-11.404 23.06-22.324 24.283 1.78 1.548 3.316 4.481 3.316 9.126 0 6.6-.08 11.897-.08 13.526 0 1.304.89 2.853 3.316 2.364 19.412-6.52 33.405-24.935 33.405-46.691C97.707 22 75.788 0 48.854 0z"
      />
    </svg>
  );
}

function Mark({ mark }: { mark?: ProviderMark }) {
  if (mark === 'google') return <GoogleMark />;
  if (mark === 'github') return <GitHubMark />;
  return <SignInIcon aria-hidden="true" className="size-[18px] text-secondary-foreground" />;
}

// A click that opens a new tab or window leaves this page where it is, unless work must finish first.
function elsewhere(e: MouseEvent) {
  return e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
}

// One button per provider, in the configured order. A press shows at once: the pressed button's
// mark turns to a spinner, its label stays where it is, and every button stops answering, so a
// second press cannot start a second attempt. They answer again if the page is still here after
// PRESS_TIMEOUT_MS or comes back from the back/forward cache.
export function ProviderButtons({
  providers,
  hrefFor,
  beforeLeave,
}: {
  providers: Provider[];
  hrefFor: (p: Provider) => string;
  // Work that must finish before the browser leaves: resolves false to stay on the page.
  beforeLeave?: () => Promise<boolean> | null;
}) {
  const [pressed, setPressed] = useState<Provider | null>(null);
  useEffect(() => {
    const restored = (e: PageTransitionEvent) => {
      if (e.persisted) setPressed(null);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  useEffect(() => {
    if (pressed === null) return;
    const t = setTimeout(() => setPressed(null), PRESS_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [pressed]);

  const press = (e: MouseEvent<HTMLAnchorElement>, p: Provider, href: string) => {
    if (pressed !== null) {
      e.preventDefault();
      return;
    }
    // Work that must finish first runs for every click, a new-tab one too, and then the sign-in
    // opens here.
    const wait = beforeLeave?.() ?? null;
    if (wait === null) {
      if (!elsewhere(e)) setPressed(p);
      return;
    }
    e.preventDefault();
    setPressed(p);
    void wait.then((go) => {
      if (go) location.assign(href);
      else setPressed(null);
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {providers.map((p) => {
        const href = hrefFor(p);
        const busy = pressed?.slug === p.slug;
        return (
          <a
            key={p.slug}
            href={href}
            aria-disabled={pressed !== null || undefined}
            aria-busy={busy || undefined}
            data-pressed={busy || undefined}
            onClick={(e) => press(e, p, href)}
            onKeyDown={(e) => {
              // A button answers Space as well as Enter.
              if (e.key === ' ') {
                e.preventDefault();
                e.currentTarget.click();
              }
            }}
            className={cn(
              'relative flex h-11 w-full items-center justify-center rounded-lg border border-[#747775] bg-white px-10 text-[15px] font-medium text-[#1f1f1f] transition-[background-color,opacity] duration-150 select-none',
              'hover:bg-[#f7f6f2] active:bg-[#efede7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
              'motion-reduce:transition-none',
              pressed !== null && 'cursor-default hover:bg-white',
              pressed !== null && !busy && 'opacity-50',
            )}
          >
            {/* At a fixed inset, so the marks line up down the list and the label never moves. */}
            <span className="absolute left-3 top-1/2 flex size-[18px] -translate-y-1/2 items-center justify-center">
              {busy ? (
                <CircleNotchIcon
                  aria-hidden="true"
                  className="size-[18px] animate-spin text-secondary-foreground motion-reduce:animate-none"
                />
              ) : (
                <Mark mark={p.mark} />
              )}
            </span>
            <span className="truncate">Sign in with {p.name}</span>
          </a>
        );
      })}
      <span role="status" className="sr-only">
        {pressed !== null ? `Opening ${pressed.name}` : ''}
      </span>
    </div>
  );
}
