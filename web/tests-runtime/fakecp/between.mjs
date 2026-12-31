// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The access between an account's machines, as the engines keep it and the control plane lists it. An account has
// none, as below the control version that has it, until a spec says what there is (/__rt/between).

import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const NAME_PADDED = 64;

export function betweenMachines({ CP, hostKeys, machineSecret, now, ulid, str16, u32, domain, b64u }) {
    // user -> machine -> { rev, key, services, grants, links, attached, held }
    const accounts = new Map();
    const newRev = () => b64u(randomBytes(16));
    const ref = (id) => Buffer.concat([str16(id), u32(1), u32(1)]);
    const keyId = (id) => createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${hostKeys[id]}"}`).digest('base64url');

    function sealName(userId, machine, kind, id, name) {
        const info = Buffer.concat([domain('lem-names-v1'), str16(CP), ref(machine)]);
        const key = Buffer.from(hkdfSync('sha256', machineSecret(machine), Buffer.alloc(0), info, 32));
        const iv = randomBytes(12);
        const c = createCipheriv('aes-256-gcm', key, iv);
        c.setAAD(Buffer.concat([domain('lem-sealed-name-v1'), str16(CP), str16(userId), ref(machine), str16(kind), str16(id)]));
        const plain = Buffer.alloc(NAME_PADDED);
        plain.write(name, 'utf8');
        return b64u(Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]));
    }

    const refused = (code, message, listener) =>
        ({ state: 'failed', extra: { error: { code, message, retryable: false, ...(listener && { listener }) } } });
    const done = (extra = {}) => ({ state: 'succeeded', extra });

    function run(at, doc) {
        const { kind, args, target } = doc;
        if (kind === 'service.create') {
            if (args.port === 9999 && args.listener_uid !== 999)
                return refused('foreign_listener', 'Port 9999 is served by another user.', { uid: 999, user: 'ollama' });
            if (at.services.some((x) => x.label === args.label)) return refused('name_taken', `This machine already has a service named ${args.label}.`);
            const id = `svc_${ulid()}`;
            at.services.push({ id, label: args.label, port: args.port });
            return done({ target: { kind: 'service', id } });
        }
        if (kind === 'service.rename') {
            for (const x of at.services) if (x.id === target.id) x.label = args.label;
            return done({ target });
        }
        if (kind === 'service.delete') {
            at.services = at.services.filter((x) => x.id !== target.id);
            at.grants = at.grants.filter((g) => g.resource !== target.id);
            at.rev = newRev();
            return done({ target });
        }
        if (kind === 'link.revoke' || kind === 'link.remove') {
            at.grants = at.grants.filter((g) => g.id !== args.grant_id);
            at.links = at.links.filter((l) => l.id !== args.link_id);
            at.rev = newRev();
            return done({ rev: at.rev });
        }
        if (args.rev !== at.rev) return refused('changed', 'The access here has changed.');
        if (kind === 'link.grant') at.grants.push({ id: args.grant_id, resource: target.id, grantee: args.grantee, not_after: args.not_after });
        if (kind === 'link.renew') for (const g of at.grants) if (g.id === args.grant_id) g.not_after = args.not_after;
        if (kind === 'link.set') {
            const { link_id: id, host, resource, not_after, listen } = args;
            const was = at.links.find((l) => l.id === id);
            at.links = at.links.filter((l) => l !== was);
            at.links.push({ id, host, resource, not_after, ...(listen && { listen }), label: `${args.machine_name}/${args.name}` });
            if (was) at.rev = newRev();
        }
        return done({ rev: at.rev });
    }

    return {
        reset: () => accounts.clear(),
        /** `said`: machine -> what it has; services and links with their names in label. */
        say(user, said) {
            accounts.set(user, Object.fromEntries(Object.entries(said).map(([id, x]) =>
                [id, { rev: newRev(), key: { alg: 'Ed25519', key_id: keyId(id) }, services: [], grants: [], links: [], ...x }])));
        },
        now: (user) => accounts.get(user) ?? {},
        listed(user, id, asksHeld) {
            const at = accounts.get(user)?.[id];
            if (at === undefined) return {};
            return { ...(asksHeld && at.held && { held: true }), key: at.key };
        },
        resources(user, userId, id, plain) {
            const at = accounts.get(user)?.[id];
            if (at === undefined) return { resources: plain };
            const sealed = (kind, r, label) => ({ ...r, name: sealName(userId, id, kind, r.ref.id, label) });
            const services = at.services.map(({ id: svc, label, port }) => sealed('service', {
                ref: { kind: 'service', id: svc }, label: 'Service', created_at: now(), updated_at: now(),
                upstream: { kind: 'loopback', port, family: 'v4' } }, label));
            return {
                resources: [...plain.map((r) => sealed(r.ref.kind, r, r.label)), ...services],
                access_rev: at.rev,
                ...(at.grants.length > 0 && { machine_grants: at.grants }),
                ...(at.links.length > 0 && { links: at.links.map(({ label, ...l }) => ({ ...l, name: sealName(userId, id, 'link', l.id, label) })) }),
                ...(at.attached && { attached: at.attached }),
            };
        },
        /** The answer to an operation of this, or null for one of another kind. */
        operate(user, id, doc) {
            if (!/^(service|link)\./.test(doc.kind)) return null;
            const at = accounts.get(user)?.[id];
            if (at === undefined) throw new Error(`fakecp: ${doc.kind} to a machine that has none of it`);
            return run(at, doc);
        },
        /** As the control plane, which keeps the message until the machine has it. */
        revoke(user, id, grant) {
            for (const g of accounts.get(user)?.[id]?.grants ?? []) if (g.id === grant) g.ending = true;
        },
        seen(user, id) {
            const at = accounts.get(user)?.[id];
            if (at) delete at.held;
        },
    };
}
