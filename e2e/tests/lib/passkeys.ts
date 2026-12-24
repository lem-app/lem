// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A person's passkeys, over Chromium's virtual authenticator. Chromium alone has one: WebKit and
// Firefox offer no way to answer a passkey prompt here.

import type { BrowserContext, CDPSession, Page } from '@playwright/test';

/** A passkey with its private key, as the authenticator hands it out. */
export interface Credential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  largeBlob?: string;
  backupEligibility?: boolean;
  backupState?: boolean;
  userName?: string;
  userDisplayName?: string;
}

interface Authenticator {
  cdp: CDPSession;
  id: string;
}

/**
 * One device: a browser context whose pages all reach the same passkeys. Chromium gives each page
 * an authenticator of its own, so a pop-out tab would otherwise have none, and what one page's
 * makes or drops is carried to the others here. Every touch is granted at once until refuse().
 */
export class Device {
  /** Times a passkey signed on this device. Making one does not count. */
  signed = 0;
  private readonly pages = new Map<Page, Promise<Authenticator>>();
  private readonly held = new Map<string, Credential>();
  private grants = true;
  private atHand = true;
  private last: Promise<void> = Promise.resolve();

  private constructor(
    private readonly synced: boolean,
    private readonly phone: boolean,
  ) {}

  /**
   * synced: false makes passkeys that say they stay on this device, as a security key's do.
   * phone: true is a phone beside the browser's own device, reached by its QR code.
   */
  static async of(context: BrowserContext, { synced = true, phone = false } = {}): Promise<Device> {
    const d = new Device(synced, phone);
    // A failure shows at ready(), which a test awaits before it uses the new page's passkeys.
    context.on('page', (p) => void d.ready(p).catch(() => {}));
    await Promise.all(context.pages().map((p) => d.ready(p)));
    return d;
  }

  /** Until page can use the device's passkeys. A page the test did not open itself needs this. */
  ready(page: Page): Promise<Authenticator> {
    let a = this.pages.get(page);
    if (a === undefined) {
      a = this.attach(page);
      this.pages.set(page, a);
      page.on('close', () => this.pages.delete(page));
    }
    return a;
  }

  private async attach(page: Page): Promise<Authenticator> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId: id } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: this.phone ? 'cable' : 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: this.grants,
        automaticPresenceSimulation: this.atHand,
        defaultBackupEligibility: this.synced,
        defaultBackupState: this.synced,
      },
    });
    cdp.on('WebAuthn.credentialAdded', ({ credential }) => void this.add([credential]));
    cdp.on('WebAuthn.credentialDeleted', ({ credentialId }) => void this.drop(credentialId));
    cdp.on('WebAuthn.credentialAsserted', () => {
      this.signed++;
    });
    for (const credential of this.held.values())
      await cdp.send('WebAuthn.addCredential', { authenticatorId: id, credential });
    return { cdp, id };
  }

  // One change at a time: what one page's authenticator made is still on its way to the others when a
  // test drops it.
  private turn(f: () => Promise<void>): Promise<void> {
    const mine = this.last.then(f);
    this.last = mine.catch(() => {});
    return mine;
  }

  private async each(f: (a: Authenticator) => Promise<unknown>): Promise<void> {
    await Promise.all(
      [...this.pages].map(async ([page, a]) => {
        try {
          await f(await a);
        } catch (e) {
          if (!page.isClosed()) throw e;
        }
      }),
    );
  }

  /** The passkeys on this device, from the authenticators themselves. */
  async passkeys(): Promise<Credential[]> {
    const all = new Map<string, Credential>();
    await this.each(async ({ cdp, id }) => {
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId: id });
      for (const c of credentials) all.set(c.credentialId, c);
    });
    return [...all.values()];
  }

  /**
   * Puts passkeys on this device, on each page that lacks them. As on a real one, there is room for one
   * passkey of a user ID, and so of a lock: the one there has to go first.
   */
  add(credentials: readonly Credential[]): Promise<void> {
    return this.turn(() => this.put(credentials));
  }

  private async put(credentials: readonly Credential[]): Promise<void> {
    for (const c of credentials) this.held.set(c.credentialId, c);
    await this.each(async ({ cdp, id }) => {
      const has = new Set(
        (await cdp.send('WebAuthn.getCredentials', { authenticatorId: id })).credentials.map((c) => c.credentialId),
      );
      for (const credential of credentials)
        if (!has.has(credential.credentialId))
          await cdp.send('WebAuthn.addCredential', { authenticatorId: id, credential });
    });
  }

  /** What a password manager does between a person's devices. */
  async syncTo(other: Device): Promise<void> {
    await other.add(await this.passkeys());
  }

  /** The device is lost, or its password manager emptied: every passkey, or the one named. */
  drop(credentialId?: string): Promise<void> {
    return this.turn(() => this.take(credentialId));
  }

  private async take(credentialId?: string): Promise<void> {
    const ids = credentialId === undefined ? (await this.passkeys()).map((c) => c.credentialId) : [credentialId];
    for (const x of ids) this.held.delete(x);
    await this.each(async ({ cdp, id }) => {
      const has = new Set(
        (await cdp.send('WebAuthn.getCredentials', { authenticatorId: id })).credentials.map((c) => c.credentialId),
      );
      for (const x of ids)
        if (has.has(x)) await cdp.send('WebAuthn.removeCredential', { authenticatorId: id, credentialId: x });
    });
  }

  /** From here on the finger is the wrong one: the prompt ends as one the person refused. */
  refuse(): Promise<void> {
    return this.verify(false);
  }

  grant(): Promise<void> {
    return this.verify(true);
  }

  /** Nobody touches this one until pickUp(): of two devices, the other answers. */
  layDown(): Promise<void> {
    return this.hold(false);
  }

  pickUp(): Promise<void> {
    return this.hold(true);
  }

  private async hold(enabled: boolean): Promise<void> {
    this.atHand = enabled;
    await this.each(({ cdp, id }) =>
      cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId: id, enabled }),
    );
  }

  private async verify(ok: boolean): Promise<void> {
    this.grants = ok;
    await this.each(({ cdp, id }) => cdp.send('WebAuthn.setUserVerified', { authenticatorId: id, isUserVerified: ok }));
  }
}

/** The touch a page's next prompt waits for: asked() once the page has asked, give() to touch. */
export interface HeldTouch {
  asked: () => Promise<void>;
  give: () => Promise<void>;
}

/**
 * A person who is asked for their passkey on this page and takes their time. Chromium never takes up
 * again a prompt its authenticator left waiting, so the page's call is held back here, and the real
 * one goes out at give(). Lasts until the page is loaded again.
 */
export async function holdTouch(page: Page): Promise<HeldTouch> {
  const held = await page.evaluateHandle(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    let ask = () => {};
    let give = () => {};
    const asked = new Promise<void>((r) => (ask = r));
    const given = new Promise<void>((r) => (give = r));
    navigator.credentials.get = async (options) => {
      ask();
      await given;
      return real(options);
    };
    return { asked, give: () => give() };
  });
  return {
    asked: () => held.evaluate((h) => h.asked),
    give: () => held.evaluate((h) => h.give()),
  };
}

/**
 * An authenticator that does not say whose passkey it used when it was asked for passkeys by name, as
 * WebAuthn allows. Chromium's own always says it. What it returns gives, for each time the page asked, how
 * many it named: Device.signed also counts Chromium looking for which of several is there. Lasts until the
 * page is loaded again.
 */
export async function keepSilent(page: Page): Promise<() => Promise<number[]>> {
  const named = await page.evaluateHandle(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    const asked: number[] = [];
    navigator.credentials.get = async (options) => {
      const n = options?.publicKey?.allowCredentials?.length ?? 0;
      asked.push(n);
      const c = await real(options);
      if (c instanceof PublicKeyCredential && n > 0) Object.defineProperty(c.response, 'userHandle', { value: null });
      return c;
    };
    return asked;
  });
  return () => named.jsonValue();
}

/**
 * For each time the page asks from here on, how many passkeys it named: Device.signed also counts Chromium
 * looking for which of several is there. Lasts until the page is loaded again.
 */
export async function presses(page: Page): Promise<() => Promise<number[]>> {
  const named = await page.evaluateHandle(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    const asked: number[] = [];
    navigator.credentials.get = (options) => {
      asked.push(options?.publicKey?.allowCredentials?.length ?? 0);
      return real(options);
    };
    return asked;
  });
  return () => named.jsonValue();
}

/** An authenticator that offers whatever passkey it has, for all that the page asked for some by name. */
export async function ignoreNames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      real({ ...options, publicKey: options?.publicKey && { ...options.publicKey, allowCredentials: [] } });
  });
}
