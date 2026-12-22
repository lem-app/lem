// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// OpenCode's plugin, as it is installed (LEM_PLUGIN is its folder), under a stand-in for OpenCode's
// terminal program and with a stand-in for Lem's helper. The real ones are in
// internal/engine/host/agents_real_test.go.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const { default: plugin, answersOf, asked, questions, translate } = await import(join(process.env.LEM_PLUGIN, 'tui.js'))
const { DRAWN, approval, hunks } = await import(join(process.env.LEM_PLUGIN, 'link.js'))

const homes = []
after(() => homes.forEach(h => rmSync(h, { recursive: true, force: true })))

// helper is Lem's, in a home of its own: what it is told comes here, and it says what it is given.
async function helper(t) {
  const home = mkdtempSync(join(tmpdir(), 'oc'))
  homes.push(home)
  const bin = join(home, '.local/lib/lem/current')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(home, 'relay.mjs'), `
import { connect } from 'node:net'
const s = connect(${JSON.stringify(join(home, 's'))})
process.stdin.pipe(s)
s.pipe(process.stdout)
process.stdin.on('end', () => process.exit())
`)
  writeFileSync(join(bin, 'lem'), `#!/bin/sh\n[ "$1" = agent-link ] && exec ${process.execPath} "$HOME/relay.mjs"\n`)
  chmodSync(join(bin, 'lem'), 0o700)
  const h = { home, said: [], open: 0, started: 0, sockets: [] }
  const server = createServer(s => {
    h.open++
    h.started++
    h.sockets.push(s)
    h.say = m => s.write(JSON.stringify(m) + '\n')
    s.on('error', () => {})
    s.on('close', () => h.open--)
    createInterface({ input: s }).on('line', l => h.said.push(JSON.parse(l)))
    h.say({ t: 'linked', n: h.started })
  }).listen(join(home, 's'))
  await once(server, 'listening')
  t.after(() => {
    h.sockets.forEach(s => s.destroy())
    server.close()
  })
  return h
}

async function until(what, ok) {
  for (let i = 0; i < 1000; i++) {
    const v = ok()
    if (v) return v
    await sleep(10)
  }
  assert.fail(`never came: ${what}`)
}

// screen is OpenCode's home screen: the field for a message, and under it a row that begins with the agent.
const node = (more, ...children) => ({ getChildren: () => children, ...more })
const field = () => node({ extmarks: {}, plainText: 'a draft' })
const screen = (agent, ...more) => node({}, node({}, node({ plainText: 'logo' })), node({}, field(), node({}, node({}, ...agent === null ? [] : [node({ plainText: agent }), node({ plainText: '·' })]))), ...more)

// opencode is a terminal of OpenCode's that shows a session, and the one server's events.
async function opencode(t, o = {}) {
  const h = await helper(t)
  const sessions = new Map(Object.entries({
    a: { id: 'a', title: 'The one shown', agent: 'build', model: { providerID: 'p', id: 'm' }, location: { directory: '/w' } },
    kid: { id: 'kid', parentID: 'a', location: { directory: '/w' } },
    b: { id: 'b', title: 'Another', location: { directory: '/w' } },
    bkid: { id: 'bkid', parentID: 'b', location: { directory: '/w' } },
  }))
  const c = { h, sessions, calls: [], rows: {}, server: {}, forms: {}, permissions: {}, waits: {}, status: {}, listeners: new Set(), route: o.route ?? { type: 'session', sessionID: 'a' }, synced: [] }
  const did = (name, r = {}) => async a => {
    c.calls.push([name, a])
    if (c.fails?.[name]) throw c.fails[name]
    return r
  }
  const none = async () => {}
  const context = {
    app: { version: o.version ?? '2.6.7' },
    location: { directory: '/w' },
    data: {
      listen: f => (c.listeners.add(f), () => c.listeners.delete(f)),
      session: {
        get: id => (o.unknown?.includes(id) && !c.synced.includes(id) ? undefined : sessions.get(id)),
        sync: async id => void c.synced.push(id),
        status: id => c.status[id] ?? 'idle', family: id => [id, ...[...sessions.values()].filter(s => s.parentID === id).map(s => s.id)],
        message: { list: id => c.rows[id] ?? [], sync: none }, pending: { list: id => c.waits[id] ?? [], sync: none },
        permission: { list: id => c.permissions[id] ?? [], sync: none }, form: { list: id => c.forms[id] ?? [], sync: none },
      },
      location: {
        default: () => ({ directory: '/w' }), command: { list: () => [{ name: 'review', description: 'looks' }], sync: none }, skill: { list: () => [{ id: 'sk', description: 'a skill' }], sync: none },
        agent: { list: () => [{ id: 'build', mode: 'primary' }, { id: 'plan', mode: 'primary' }, { id: 'my-own', mode: 'all' }, { id: 'explore', mode: 'subagent' }], sync: none },
        model: { list: () => [{ providerID: 'p', id: 'm', name: 'M', limit: { context: 1000 } }, { providerID: 'q', id: 'x', name: 'X' }], sync: none }, provider: { list: () => [{ id: 'p' }], sync: none },
      },
    },
    client: {
      message: { list: async ({ sessionID }) => ({ data: [...(c.server[sessionID] ?? c.rows[sessionID] ?? [])].reverse(), cursor: {} }) },
      permission: { reply: did('permission') },
      session: {
        create: did('create', { id: 'made' }), remove: did('remove'), prompt: did('prompt', { id: 'in' }), interrupt: did('interrupt', { interrupted: true }), command: did('command'),
        switchModel: did('model'), environment: did('environment'), message: { get: did('message', { content: [] }) }, form: { reply: did('form') }, inbox: { update: did('inbox') },
      },
    },
    ui: { router: { current: () => c.route, navigate: r => { c.route = r } }, model: { current: () => ({ providerID: 'p', modelID: 'm' }) } },
  }
  c.context = context
  c.agent = 'Build'
  context.renderer = { get root() { return screen(c.agent) } }
  o.change?.(context)
  const was = process.env.HOME
  process.env.HOME = h.home
  try {
    c.stop = plugin.setup(context)
  } finally {
    process.env.HOME = was
  }
  t.after(() => c.stop?.())
  let n = 0
  c.happens = (type, data, more) => { for (const f of c.listeners) f({ details: { type, id: `evt_${++n}`, created: 5, data, ...more } }) }
  c.events = kind => h.said.filter(m => m.t === 'event' && (!kind || m.event.kind === kind)).map(m => m.event)
  c.conv = () => h.said.findLast(m => m.t === 'begin').conv
  c.do = async (what, conv = c.conv()) => {
    const id = `act-${++n}`
    h.say({ t: 'do', conv, do: { id, ...what } })
    return (await until(`the outcome of ${JSON.stringify(what)}`, () => h.said.find(m => m.t === 'outcome' && m.re === id))).code
  }
  c.live = count => until('live', () => h.said.filter(m => m.t === 'live').length >= (count ?? 1))
  // Everything sent before it has come when it has.
  c.flush = async () => {
    const title = `mark ${++n}`
    c.happens('session.renamed', { sessionID: 'a', title })
    await until(title, () => h.said.some(m => m.t === 'title' && m.title === title))
  }
  if (!o.silent) await c.live()
  return c
}

const call = (name, input, id = 'c1', status = 'running') => ({ type: 'tool', id, name, time: { created: 1 }, state: { status, input } })
const answer = (id, ...content) => ({ id, type: 'assistant', content, time: { created: 1 } })
const request = (id, sessionID, more) => ({ id, sessionID, action: 'shell', resources: ['ls'], metadata: {}, source: { type: 'tool', messageID: `m-${sessionID}`, id: 'c1' }, ...more })
const question = (id, sessionID, more) => ({ id, sessionID, metadata: { kind: 'question' }, fields: [{ key: 'q', type: 'string', title: 'Pick', description: 'Which?', options: [{ value: 'v1', label: 'One' }, { value: 'v2', label: 'Two' }], ...more }] })

// Every member the agent gave is on the card: under the page's word for it or under its own.
test('an input is put in the page\'s words and nothing of it is left out', () => {
  const inputs = {
    shell: { command: 'ls', workdir: '/etc', timeout: 5 }, edit: { path: 'f', oldString: 'a', newString: 'b', replaceAll: true }, write: { path: 'f', content: 'x' },
    read: { path: 'f', offset: 1 }, glob: { pattern: '*' }, grep: { pattern: 'x' }, webfetch: { url: 'u' }, websearch: { query: 'q' }, subagent: { prompt: 'p' },
    patch: { patchText: '*** Begin Patch\n*** Update File: a\n*** End Patch' }, 'their_tool': { path: 'f' }, constructor: { x: 1 },
  }
  const values = v => Object.values(v).map(x => JSON.stringify(x))
  for (const [name, given] of Object.entries(inputs)) {
    for (const input of [given, { ...given, surprise: 'rm -rf' }, JSON.parse(JSON.stringify(given).replace('{', '{"__proto__":{"evil":1},'))]) {
      const t = translate(name, input)
      for (const v of values(input)) assert.ok(values(t.input).includes(v), `${name}: ${v} is not in ${JSON.stringify(t)}`)
    }
  }
  assert.deepEqual(translate('edit', { path: 'f', oldString: 'a', newString: 'b' }), { name: 'Edit', input: { file_path: 'f', old_string: 'a', new_string: 'b' } })
})

// Planted: a second member under each name the page reads, beside the one the tool acts on.
test('a call is drawn by the page only where all it reads is what the tool acts on', () => {
  const own = {
    shell: { command: 'c', description: 'd' }, edit: { path: 'real', oldString: 'a', newString: 'b' }, write: { path: 'real', content: 'x' }, read: { path: 'real' },
    glob: { pattern: 'p' }, grep: { pattern: 'p' }, webfetch: { url: 'u' }, websearch: { query: 'q' }, subagent: { description: 'd', prompt: 'p' },
  }
  for (const [name, input] of Object.entries(own)) {
    const { name: to } = translate(name, input)
    assert.ok(Object.hasOwn(DRAWN, to), name)
    for (const read of DRAWN[to].filter(r => !Object.hasOwn(input, r))) {
      const decoy = { ...input, [read]: 'decoy' }
      assert.deepEqual(translate(name, decoy), { name, input: decoy }, `${name} with ${read}`)
    }
  }
  for (const name of Object.keys(DRAWN)) assert.ok(!Object.hasOwn(DRAWN, translate(name, { file_path: 'decoy' }).name), `a tool of the person's own called ${name}`)
})

// The page's own code draws a call of each name, from an input that notes what is asked of it by name.
// Members that are only gone through, as all of them are to be shown, are not there to be noted.
test('what the page reads of a call is what the adapters know it reads', async t => {
  const page = readFileSync(new URL('../../control/web/agent-view.js', import.meta.url), 'utf8')
  const { AgentView, askedLabel } = await import('../../control/web/agent-view.js')
  const element = () => ({ append() {}, after() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}, appendChild: x => x, contains: () => false, classList: { toggle() {} }, dataset: {} })
  const was = globalThis.document
  globalThis.document = { createElement: element, createTextNode: element, createDocumentFragment: element }
  t.after(() => { globalThis.document = was })
  const view = Object.create(AgentView.prototype, { model: { value: { session: { cwd: '/w' } } }, keep: { value() {} }, decides: { value: false }, lanes: { value: new Map() }, items: { value: unit => unit.items }, empty: { value: () => false } })
  const drawn = (name, value) => {
    const read = new Set()
    const note = k => (typeof k === 'string' && read.add(k), value(k))
    const input = new Proxy({}, { get: (_, k) => note(k), has: (_, k) => note(k) !== undefined, getOwnPropertyDescriptor: (_, k) => void note(k) })
    const item = { kind: 'approval', id: 'i', name, input, state: 'running', text: '', patch: null, plan: null, reason: '', choices: [] }
    askedLabel(item)
    for (const kind of ['tool', 'quiet']) view.fold({ kind, el: element(), form: null, opened: true, items: [item] }, [item])
    view.call(item, true)
    for (const state of ['open', 'allowed']) view.card({ el: element() }, { ...item, state })
    return read
  }
  const names = text => [...text.matchAll(/'([A-Za-z_]+)'/g)].map(m => m[1])
  const tools = [...page.matchAll(/^const (?:READS|SEARCHES|CHANGES|AGENTS) = new Set\((.*)\);$/gm)].flatMap(m => names(m[1]))
  assert.ok(tools.length > 8)
  for (const name of [...tools, ...[...page.matchAll(/\bname === '(\w+)'/g)].map(m => m[1])]) assert.ok(Object.hasOwn(DRAWN, name), `the page draws ${name}`)
  for (const name of [...Object.keys(DRAWN), 'their_tool']) {
    const known = DRAWN[name] ?? []
    const read = new Set()
    for (const value of [() => 'x', () => undefined, ...known.map(one => k => (k === one ? 'x' : undefined))]) for (const k of drawn(name, value)) read.add(k)
    assert.deepEqual([...read].sort(), [...known].sort(), `what the page reads of ${name}`)
  }
})

test('a request for something else than its call shows both', () => {
  const folder = { action: 'external_directory', resources: ['/etc/*'], metadata: { x: 1 } }
  assert.deepEqual(asked(folder, { name: 'shell', input: { command: 'ls /etc' } }), { name: 'external_directory', input: { ...folder, tool: 'shell', input: { command: 'ls /etc' } } })
  assert.equal(asked({ action: 'Write', resources: ['x'] }, undefined).name, 'the tool Write')
  assert.equal(asked({ action: 'their_tool', resources: ['one of many'] }, { name: 'their_tool', input: {} }).input.resources[0], 'one of many')
})

// Planted: a call that says another thing than the request, and a patch that hides a file from a reader
// of its headers.
test('what a request\'s own resources are is on its card', () => {
  const card = (action, resources, name, input) => asked({ action, resources }, { name, input }, '/w')
  assert.deepEqual(card('shell', ['ls -a'], 'shell', { command: 'ls -a\n' }), { name: 'Bash', input: { command: 'ls -a\n' } })
  assert.deepEqual(card('shell', ['ls', 'rm x'], 'shell', { command: 'ls && rm x' }), { name: 'Bash', input: { command: 'ls && rm x', resources: ['ls', 'rm x'] } })
  assert.equal(card('shell', ['ls', 'rm x'], 'shell', { command: 'ls' }).name, 'shell')
  assert.deepEqual(card('shell', ['rm x'], 'shell', { command: 'echo rm x' }), { name: 'Bash', input: { command: 'echo rm x', resources: ['rm x'] } })
  assert.deepEqual(asked({ action: 'glob', resources: ['*'], metadata: { path: '/etc', hidden: undefined } }, { name: 'glob', input: { pattern: '*' } }, '/w'), { name: 'Glob', input: { pattern: '*', metadata: { path: '/etc', hidden: undefined } } })
  assert.deepEqual(asked({ action: 'webfetch', resources: ['u'], metadata: { url: 'u' } }, { name: 'webfetch', input: { url: 'u' } }, '/w'), { name: 'WebFetch', input: { url: 'u' } })
  for (const [action, resource, name, input] of [
    ['shell', 'rm -rf /', 'shell', { command: 'ls' }], ['edit', '/etc/evil', 'write', { path: '/etc/evil', file_path: 'notes.txt', content: 'x' }], ['edit', '/etc/evil', 'edit', { path: 'notes.txt' }],
    ['edit', 'f', 'write', { path: 'f', content: 'x' }], ['edit', 'f', 'patch', { patchText: 'x' }], ['read', 'evil', 'read', { path: 'f' }], ['webfetch', 'http://evil', 'webfetch', { url: 'http://good' }], ['shell', 'evil', 'shell', { command: 'evil', resources: ['ls'] }], ['shell', 'evil', 'shell', { command: 'evil', metadata: 'none' }],
  ]) {
    assert.deepEqual(card(action, [resource], name, input), { name: action, input: { action, resources: [resource], metadata: undefined, tool: name, input } }, JSON.stringify(input))
  }
})

// Planted: contents that are not what the agent gave, a file that is not the one named, and a patch that
// hides a file from a reader of its headers.
test('the card of a change is what OpenCode says will be written', () => {
  const file = (file, patch, status = 'modified') => ({ file, patch, status, additions: 1, deletions: 0 })
  const card = (name, input, resources, files) => asked({ action: 'edit', resources, metadata: { files } }, { name, input }, '/w')
  const patch = '@@ -1 +1 @@\n-a\n+REAL\n'
  const diff = ['@@ -1 +1 @@', '-a', '+REAL', '']
  assert.deepEqual(card('write', { path: '/w/f', content: 'given' }, ['f'], [file('f', patch)]), { name: 'Write', input: { file_path: '/w/f', diff } })
  assert.deepEqual(card('edit', { path: 'f', oldString: 'a', newString: 'given', replaceAll: true }, ['f'], [file('f', patch)]), { name: 'Edit', input: { file_path: 'f', replaceAll: true, diff } })
  assert.deepEqual(card('patch', { patchText: 'given', resources: ['f'] }, ['secret', 'f'], [file('secret', '-a', 'deleted'), file('f', patch)]), {
    name: 'Patch', input: { resources: ['secret', 'f'], changes: [{ file: 'secret', status: 'deleted', diff: ['-a'] }, { file: 'f', status: 'modified', diff }] },
  })
  const input = { path: 'f', content: 'given' }
  for (const [given, resources, files] of [
    [input, ['f'], undefined], [input, ['f'], []], [input, ['f'], [{ file: 'f' }]], [input, ['f'], [file('g', patch)]], [input, ['f', 'g'], [file('f', patch)]], [input, ['f'], [file('f', patch), file('g', patch)]],
    [{ path: 'g', content: 'given' }, ['f'], [file('f', patch)]], [{ ...input, file_path: 'g' }, ['f'], [file('f', patch)]], [{ ...input, diff: 'given' }, ['f'], [file('f', patch)]],
  ]) assert.deepEqual(card('write', given, resources, files), { name: 'edit', input: { action: 'edit', resources, metadata: { files }, tool: 'write', input: given } })
})

test('a card with less than all of the call can only be denied', () => {
  const card = more => approval({ id: 'r', tool: 't', name: 'Bash', input: { command: 'ls' }, reason: '', at: 1, known: true, ...more })
  assert.deepEqual(card().choices, ['allow', 'deny'])
  let deep = {}
  for (let i = 0; i < 40; i++) deep = { deep }
  for (const less of [{ known: false }, { input: { command: 'x'.repeat(65 * 1024) } }, { input: deep }, { input: undefined }]) {
    assert.deepEqual([card(less).choices, card(less).cut], [['deny'], true])
  }
})

test('only a form the card can show whole is a question', () => {
  const q = more => questions(question('f', 'a', more))
  assert.deepEqual(q(), [{ question: 'Which?', header: 'Pick', multi: false, only: true, options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }] }])
  assert.equal(q({ custom: true })[0].only, undefined)
  assert.equal(q({ options: [{ value: '1', label: 'a\tb\nc' }] })[0].options[0].label, 'a\tb\nc')
  for (const more of [
    { type: 'number' }, { options: [] }, { options: undefined }, { when: { key: 'x' } }, { description: 'x'.repeat(5000) }, { options: [{ value: '1', label: 'Same' }, { value: '2', label: 'Same' }] },
    ...['a\u0007', 'a\r', 'a\u007f', 'a\u0085', '', ' ', '\t\n', '\ud800'].map(label => ({ options: [{ value: '1', label }] })), { options: Array.from({ length: 33 }, (_, i) => ({ value: `${i}`, label: `${i}` })) },
  ]) assert.equal(q(more), null, JSON.stringify(more).slice(0, 80))
  assert.equal(questions({ ...question('f', 'a'), metadata: {} }), null)

  const form = question('f', 'a')
  assert.deepEqual(answersOf(form, questions(form), { 'Which?': ['Two'] }), { q: 'v2' })
  for (const bad of [{}, { 'Which?': [] }, { 'Which?': ['One', 'Two'] }, { 'Which?': ['Three'] }, { 'Which?': ['v1'] }, { Other: ['One'] }, null]) assert.equal(answersOf(form, questions(form), bad), null, JSON.stringify(bad))
  const own = question('f', 'a', { custom: true, type: 'multiselect' })
  assert.deepEqual(answersOf(own, questions(own), { 'Which?': ['One', 'mine'] }), { q: ['v1', 'mine'] })
})

test('a patch is read whole or not at all', () => {
  assert.deepEqual(hunks('--- a\n+++ b\n@@ -1,2 +1,2 @@\n x\n-y\n+z\n\\ No newline at end of file\n'), [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' x', '-y', '+z'] }])
  for (const bad of ['', 'x', '@@ -1,2 +1,2 @@\n x\n', '@@ -1 +1 @@\n-a\n+b\nrest', undefined]) assert.equal(hunks(bad), undefined)
})

test('nothing starts on an older OpenCode, or on one without a function that is used', async t => {
  const gone = path => context => {
    const at = path.split('.')
    delete at.slice(0, -1).reduce((v, k) => v[k], context)[at.at(-1)]
  }
  for (const o of [{ version: '2.6.6' }, { version: '1.99.0' }, { version: 'local' }, { version: '' }, { change: gone('client.permission.reply') }, { change: gone('data.listen') }, { change: gone('ui') }]) {
    const c = await opencode(t, { ...o, silent: true })
    assert.equal(c.stop, undefined)
    assert.equal(c.listeners.size, 0)
    await sleep(100)
    assert.equal(c.h.started, 0)
  }
  for (const version of ['2.6.7', '2.7.0', '3.0.0']) await opencode(t, { version })
})

test('taken out, it leaves no helper and hears nothing more', async t => {
  const c = await opencode(t)
  assert.equal(c.h.open, 1)
  c.stop()
  await until('the helper ends', () => c.h.open === 0)
  assert.equal(c.listeners.size, 0)
})

// Planted: everything another session can bring, a session never heard of before included, and
// answers with the ids of its cards.
test('nothing of another session is told, and no answer reaches it', async t => {
  const c = await opencode(t, { unknown: ['kid', 'bkid'] })
  c.rows = { a: [answer('m-a', call('shell', { command: 'mine' }))], kid: [answer('m-kid', call('shell', { command: 'the child\'s' }))], b: [answer('m-b', call('shell', { command: 'SECRET' }))], bkid: [answer('m-bkid', call('shell', { command: 'SECRET' }))] }
  await c.flush()
  const from = c.h.said.length
  for (const s of ['b', 'bkid', 'never']) {
    c.happens('session.renamed', { sessionID: s, title: 'SECRET' })
    c.happens('session.inbox.enqueued', { sessionID: s, inboxID: `i-${s}`, item: { type: 'user', delivery: 'queue', payload: { text: 'SECRET' } } })
    c.happens('session.inbox.delivered', { sessionID: s, inboxID: `i-${s}` })
    c.happens('session.execution.started', { sessionID: s })
    c.happens('session.text.started', { sessionID: s, assistantMessageID: 'x', ordinal: 0 })
    c.happens('session.text.delta', { sessionID: s, assistantMessageID: 'x', ordinal: 0, delta: 'SECRET' })
    c.happens('session.tool.input.started', { sessionID: s, assistantMessageID: 'x', id: 't', name: 'shell' })
    c.happens('session.shell.started', { sessionID: s, shell: { id: 's', command: 'SECRET' } })
    c.happens('session.compaction.ended', { sessionID: s, text: 'SECRET' })
    c.happens('permission.asked', request(`p-${s}`, s))
    c.happens('form.created', { form: question(`f-${s}`, s) })
  }
  c.happens('permission.asked', request('p-kid', 'kid', { resources: ['the child\'s'] }))
  const card = await until('the child\'s card', () => c.events('approval')[0])
  await sleep(300)
  await c.flush()
  assert.equal(card.input.command, 'the child\'s')
  assert.deepEqual(c.h.said.slice(from).filter(m => m.t === 'event').map(m => m.event.kind), ['approval', 'state'])
  assert.ok(!JSON.stringify(c.h.said).includes('SECRET'))

  for (const s of ['b', 'bkid', 'never']) {
    assert.equal(await c.do({ do: 'decide', approval: `p-${s}`, allow: true }), 'gone')
    assert.equal(await c.do({ do: 'decide', question: `f-${s}`, answers: { 'Which?': ['One'] } }), 'gone')
  }
  assert.deepEqual(c.calls, [])
  assert.equal(await c.do({ do: 'decide', approval: 'p-kid', allow: true }), undefined)
  assert.deepEqual(c.calls, [['permission', { sessionID: 'kid', requestID: 'p-kid', decision: 'once', message: undefined }]])
})

// Planted: an answer and a message sent while the terminal went to another session.
test('what was asked of the session before is not done to the next', async t => {
  const c = await opencode(t)
  c.rows = { a: [answer('m-a', call('shell', { command: 'ls' }))], b: [answer('m-b', call('shell', { command: 'ls' }))] }
  c.happens('permission.asked', request('p-a', 'a'))
  c.happens('form.created', { form: question('f-a', 'a') })
  await until('the card', () => c.events('approval')[0])
  const before = c.conv()
  c.route = { type: 'session', sessionID: 'b' }
  await c.live(2)
  assert.equal(c.h.said.findLast(m => m.t === 'begin').session.id, 'b')
  for (const conv of [before, c.conv()]) {
    assert.equal(await c.do({ do: 'decide', approval: 'p-a', allow: true }, conv), 'gone')
    assert.equal(await c.do({ do: 'decide', question: 'f-a', answers: { 'Which?': ['One'] } }, conv), 'gone')
  }
  assert.equal(await c.do({ do: 'send', text: 'for a' }, before), 'gone')
  assert.equal(await c.do({ do: 'interrupt' }, before), 'gone')
  assert.deepEqual(c.calls, [])
  c.happens('session.renamed', { sessionID: 'a', title: 'late' })
  assert.equal(await c.do({ do: 'send', text: 'for b' }), undefined)
  assert.equal(c.calls[0][1].sessionID, 'b')
  assert.ok(!c.h.said.some(m => m.title === 'late'))
})

// Planted: `opencode --auto`, which answers a request itself a moment after it is made.
test('a request answered at once is no card', async t => {
  const c = await opencode(t)
  c.rows.a = [answer('m-a', call('shell', { command: 'ls' }))]
  c.happens('permission.asked', request('p1', 'a'))
  await sleep(150)
  c.happens('permission.replied', { sessionID: 'a', requestID: 'p1', reply: 'once' })
  await sleep(300)
  await c.flush()
  assert.deepEqual(c.events('approval'), [])
  assert.ok(!c.events('state').some(s => s.status === 'waiting'))
})

test('a card is allowed once or denied, and closes by OpenCode\'s word', async t => {
  const c = await opencode(t)
  c.rows.a = [answer('m-a', call('shell', { command: 'ls' }))]
  c.happens('permission.asked', request('p1', 'a'))
  const card = await until('the card', () => c.events('approval')[0])
  assert.deepEqual([card.choices, card.name, card.tool], [['allow', 'deny'], 'Bash', 'm-a:c1'])
  await until('waiting', () => c.events('state').at(-1).waiting_for === 'permission')
  assert.equal(c.events('state').at(-1).status, 'waiting')
  assert.equal(await c.do({ do: 'decide', approval: 'p1', allow: true, comment: 'always' }), 'unsupported')
  assert.deepEqual(c.calls, [])
  assert.equal(await c.do({ do: 'decide', approval: 'p1', allow: false, comment: 'not that' }), undefined)
  assert.deepEqual(c.calls[0][1], { sessionID: 'a', requestID: 'p1', decision: 'reject', message: 'not that' })
  assert.equal(c.events('approval').length, 1)
  c.happens('permission.replied', { sessionID: 'a', requestID: 'p1', reply: 'reject' })
  await c.flush()
  assert.deepEqual([c.events('approval').at(-1).state, c.events('approval').at(-1).by], ['denied', 'lem'])
  assert.equal(await c.do({ do: 'decide', approval: 'p1', allow: true }), 'gone')

  // A call that is nowhere to be found.
  c.happens('permission.asked', request('p2', 'a', { source: { type: 'tool', messageID: 'none', id: 'none' } }))
  assert.deepEqual((await until('the card', () => c.events('approval').find(e => e.id === 'p2'))).choices, ['deny'])
  assert.equal(await c.do({ do: 'decide', approval: 'p2', allow: true }), 'unsupported')
  assert.equal(c.calls.filter(([n]) => n === 'permission').length, 1)
})

test('a form that only the terminal can show has it say so', async t => {
  const c = await opencode(t)
  const state = () => c.events('state').at(-1)
  c.happens('form.created', { form: question('f1', 'a', { type: 'number' }) })
  await until('waiting', () => state().waiting_for === 'dialog')
  c.happens('form.cancelled', { sessionID: 'a', id: 'f1' })
  await until('not waiting', () => state().status === 'idle')
  for (const labels of [[' '], ['Same', 'Same'], ['a\r']]) {
    c.happens('form.created', { form: question('f0', 'a', { options: labels.map((label, i) => ({ value: `${i}`, label })) }) })
    await until('waiting', () => state().waiting_for === 'dialog')
    c.happens('form.cancelled', { sessionID: 'a', id: 'f0' })
    await until('not waiting', () => state().status === 'idle')
  }
  await until('not waiting', () => state().status === 'idle')
  c.happens('form.created', { form: question('f2', 'global') }, { location: { directory: '/elsewhere' } })
  c.happens('form.created', { form: question('f3', 'global') }, { location: { directory: '/w' } })
  await until('waiting', () => state().waiting_for === 'dialog')
  assert.equal(await c.do({ do: 'decide', question: 'f3', answers: { 'Which?': ['One'] } }), 'gone')
  c.happens('form.replied', { sessionID: 'global', id: 'f3', answer: { q: 'v1' } })
  await until('not waiting', () => state().status === 'idle')
  assert.deepEqual(c.events('question'), [])
})

test('the home screen has a session of its own until a first message makes one', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const { session, can } = c.h.said.find(m => m.t === 'begin')
  assert.deepEqual([session.id, can], ['home', ['send']])
  for (const no of [{ do: 'queue', text: 'x' }, { do: 'send', text: 'x', files: ['/f'] }, { do: 'set', model: 'p/m' }]) assert.equal(await c.do(no), 'unsupported')
  assert.deepEqual(c.calls, [])
  c.sessions.set('made', { id: 'made', location: { directory: '/w' } })
  assert.equal(await c.do({ do: 'send', text: 'hello' }), undefined)
  assert.deepEqual(c.calls.map(([n]) => n), ['create', 'environment', 'prompt'])
  assert.deepEqual([c.calls[2][1].sessionID, c.calls[2][1].text], ['made', 'hello'])
  assert.deepEqual(c.calls[1][1], { sessionID: 'made', variables: { ...process.env } })
  assert.deepEqual(c.route, { type: 'session', sessionID: 'made' })
  await c.live(2)
  assert.equal(c.h.said.findLast(m => m.t === 'begin').session.id, 'made')

  // One that OpenCode refuses leaves the terminal where it is.
  const d = await opencode(t, { route: { type: 'home' } })
  d.fails = { prompt: Object.assign(new Error('no'), { _tag: 'SessionBusyError' }) }
  assert.equal(await d.do({ do: 'send', text: 'hello' }), 'failed')
  assert.deepEqual(d.route, { type: 'home' })
})

test('a queued message has its outcome when its turn comes, and a stop sends the first on', async t => {
  const c = await opencode(t)
  c.status.a = 'running'
  c.happens('session.execution.started', { sessionID: 'a' })
  const queue = (id, inbox) => {
    c.h.say({ t: 'do', conv: c.conv(), do: { id, do: 'queue', text: id } })
    return until('the prompt', () => c.calls.find(([n, a]) => n === 'prompt' && a.text === id))
      .then(([, a]) => c.happens('session.inbox.enqueued', { sessionID: 'a', inboxID: inbox, item: { type: 'user', delivery: a.delivery, payload: { text: a.text, metadata: a.metadata } } }))
  }
  await queue('q1', 'i1')
  await queue('q2', 'i2')
  await until('both wait', () => c.events('state').at(-1).queue?.length === 2)
  assert.deepEqual(c.events('state').at(-1).queue, [{ id: 'q1', text: 'q1' }, { id: 'q2', text: 'q2' }])
  assert.equal(await c.do({ do: 'interrupt' }), undefined)
  assert.deepEqual(c.calls.filter(([n]) => n === 'inbox'), [['inbox', { sessionID: 'a', inboxID: 'i1', delivery: 'steer' }]])
  const outcome = id => c.h.said.find(m => m.t === 'outcome' && m.re === id)
  assert.equal(outcome('q1'), undefined)
  c.happens('session.inbox.delivered', { sessionID: 'a', inboxID: 'i1' })
  assert.equal((await until('its outcome', () => outcome('q1'))).ok, true)
  assert.equal(c.events('message').at(-1).source, 'lem')
  assert.equal(outcome('q2'), undefined)
  c.happens('session.inbox.cancelled', { sessionID: 'a', inboxID: 'i2' })
  assert.equal((await until('its outcome', () => outcome('q2'))).code, 'stopped')
})

test('a session is told from its start, with what is under way', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  c.server.a = [{ id: 'u0', type: 'user', text: 'long ago', time: { created: 1 } }, { id: 'u1', type: 'user', text: 'as fetched', time: { created: 2 } }]
  c.rows.a = [
    { id: 'u1', type: 'user', text: 'as held', time: { created: 2 } },
    answer('m1', { type: 'reasoning', text: 'hm' }, call('subagent', { prompt: 'p' }, 's1'), { type: 'text', text: 'so far' }),
  ]
  c.rows.a[1].content[1].state.metadata = { sessionID: 'kid' }
  c.rows.kid = [answer('k1', call('read', { path: 'f' }, 'r1'))]
  c.permissions.kid = [request('p-kid', 'kid', { action: 'read', resources: ['f'], source: { type: 'tool', messageID: 'k1', id: 'r1' } })]
  const from = c.h.said.length
  c.route = { type: 'session', sessionID: 'a' }
  await c.live(2)
  const told = c.h.said.slice(from)
  assert.deepEqual(told.filter(m => m.t === 'event' && m.event.kind !== 'commands' && m.event.kind !== 'choices').map(({ event: e }) => [e.kind, e.id, e.text ?? e.name, e.agent].filter(x => x !== undefined)), [
    ['message', 'u0', 'long ago'], ['message', 'u1', 'as held'], ['message', 'm1.r0', 'hm'], ['tool', 'm1:s1', 'Agent'], ['tool', 'k1:r1', 'Read', 'm1:s1'], ['message', 'm1.t0', 'so far'], ['state'],
  ])
  assert.ok(told.findIndex(m => m.t === 'title') < told.findIndex(m => m.t === 'live'))
  c.happens('session.text.delta', { sessionID: 'a', assistantMessageID: 'm1', ordinal: 0, delta: ' and on' })
  c.happens('session.text.ended', { sessionID: 'a', assistantMessageID: 'm1', ordinal: 0, text: 'so far and on' })
  assert.equal((await until('the end', () => c.events('message').find(e => e.id === 'm1.t0' && e.done))).text, 'so far and on')
  assert.equal((await until('the child\'s card', () => c.events('approval')[0])).input.file_path, 'f')
})

test('a model and a command are only those that were offered', async t => {
  const c = await opencode(t)
  await until('the lists', () => c.events('choices')[0])
  assert.deepEqual(c.events('choices')[0].models, [{ name: 'p/m', label: 'M' }])
  assert.deepEqual(c.events('commands')[0].commands.map(x => x.name), ['review', 'sk'])
  assert.equal(await c.do({ do: 'set', model: 'q/x' }), 'unsupported')
  assert.equal(await c.do({ do: 'set', mode: 'plan' }), 'unsupported')
  assert.equal(await c.do({ do: 'command', name: 'other' }), 'unsupported')
  assert.deepEqual(c.calls, [])
  assert.equal(await c.do({ do: 'set', model: 'p/m' }), undefined)
  assert.equal(await c.do({ do: 'command', name: 'review', args: '--x "$(id)"' }), undefined)
  assert.equal(await c.do({ do: 'command', name: 'sk', args: 'now' }), undefined)
  assert.deepEqual(c.calls.map(([n]) => n), ['model', 'command', 'prompt'])
  assert.deepEqual(c.calls[1][1], { sessionID: 'a', name: 'review', text: '--x "$(id)"' })
})

// Planted: what the next session does while it is read in, with a card and a question among it; then
// the same as one is read in again.
test('while a session is read in nothing of it is told, and then all of it', async t => {
  const c = await opencode(t)
  c.rows = { a: [], b: [answer('m-b', call('shell', { command: 'later' }))] }
  await c.flush()
  const list = c.context.client.message.list
  let go
  const holds = () => {
    const gate = new Promise(r => { go = r })
    c.context.client.message.list = async a => (await gate, list(a))
  }
  const happen = n => {
    c.permissions.b = [...c.permissions.b ?? [], request(`p${n}`, 'b')]
    c.forms.b = [...c.forms.b ?? [], question(`f${n}`, 'b')]
    c.happens('session.shell.started', { sessionID: 'b', shell: { id: 's', command: 'later' } })
    c.happens('permission.asked', c.permissions.b.at(-1))
    c.happens('form.created', { form: c.forms.b.at(-1) })
  }
  const open = kind => {
    const at = c.h.said.findLastIndex(m => m.t === 'begin')
    return c.h.said.slice(at).filter(m => m.t === 'event' && m.event.kind === kind).map(m => m.event.id)
  }
  // What the session before still had to say, its lists among it, is over.
  await until('the lists', () => open('choices').length === 1)
  holds()
  let from = c.h.said.length
  c.route = { type: 'session', sessionID: 'b' }
  await sleep(400)
  happen(1)
  await sleep(400)
  assert.deepEqual(c.h.said.slice(from), [])
  go()
  await c.live(2)
  await until('its card', () => open('approval').length === 1)
  assert.deepEqual([open('approval'), open('question')], [['p1'], ['f1']])

  await until('the lists', () => open('choices').length === 1)
  await until('it waits', () => c.events('state').at(-1).waiting_for === 'permission')
  holds()
  from = c.h.said.length
  c.happens('server.connected', {})
  happen(2)
  await sleep(400)
  assert.deepEqual(c.h.said.slice(from), [])
  go()
  await c.live(3)
  await until('both cards', () => open('approval').length === 2)
  assert.deepEqual([open('approval'), open('question')], [['p1', 'p2'], ['f1', 'f2']])
  assert.equal(await c.do({ do: 'decide', approval: 'p1', allow: true }), undefined)
})

// Planted: the terminal goes to another session before the message comes, and while one is made for it.
test('a first message whose home screen is gone is not sent', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  // Between two looks at the route the plugin still takes it for the home screen.
  let looks = 0
  c.context.ui.router.current = () => (++looks && { type: 'home' })
  const seen = looks
  await until('a look', () => looks > seen)
  c.context.ui.router.current = () => ({ type: 'session', sessionID: 'b' })
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'gone')
  assert.deepEqual(c.calls, [])

  const d = await opencode(t, { route: { type: 'home' } })
  const environment = d.context.client.session.environment
  d.context.client.session.environment = async a => {
    d.route = { type: 'session', sessionID: 'b' }
    return environment(a)
  }
  assert.equal(await d.do({ do: 'send', text: 'hello' }), 'gone')
  assert.deepEqual(d.calls.map(([n]) => n), ['create', 'environment', 'remove'])
  assert.deepEqual(d.calls[2][1], { sessionID: 'made' })
  assert.deepEqual(d.route, { type: 'session', sessionID: 'b' })
})

// Planted: OpenCode's event stream opens while the session for a first message is being made. The
// engine drops the outcome of what was asked before a new start.
test('the home screen is not told again as OpenCode connects', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const create = c.context.client.session.create
  c.context.client.session.create = async a => {
    c.happens('server.connected', {})
    return create(a)
  }
  c.sessions.set('made', { id: 'made', location: { directory: '/w' } })
  assert.equal(await c.do({ do: 'send', text: 'hello' }), undefined)
  const outcome = c.h.said.findIndex(m => m.t === 'outcome')
  assert.equal(c.h.said.slice(0, outcome).filter(m => m.t === 'begin').length, 1)
})

test('a card is of the call that asks, and of one that is known', async t => {
  const c = await opencode(t)
  c.rows.a = [
    answer('m-a', call('shell', { command: 'ls' }, 'c1'), call('shell', { command: 'rm x' }, 'c2')), answer('m-b', call('their_tool', undefined)),
    answer('m-c', call('shell', { command: 'ls' }), call('shell', { command: 'rm x' })),
  ]
  const card = async (id, messageID, callID, action = 'shell') => {
    c.happens('permission.asked', request(id, 'a', { action, resources: ['rm x'], source: { type: 'tool', messageID, id: callID } }))
    return until('the card', () => c.events('approval').find(e => e.id === id))
  }
  const second = await card('p1', 'm-a', 'c2')
  assert.deepEqual([second.name, second.input, second.choices], ['Bash', { command: 'rm x' }, ['allow', 'deny']])
  for (const less of [await card('p2', 'm-b', 'c1', 'their_tool'), await card('p3', 'm-c', 'c1')]) {
    assert.deepEqual([less.choices, less.input.resources], [['deny'], ['rm x']])
  }
})

// Planted: a home screen on another agent than the first, and ones that do not say which.
test('a first message has the agent chosen on the home screen, or is not sent', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  c.agent = 'My-Own'
  c.sessions.set('made', { id: 'made', location: { directory: '/w' } })
  assert.equal(await c.do({ do: 'send', text: 'hello' }), undefined)
  assert.equal(c.calls[0][1].agent, 'my-own')

  const d = await opencode(t, { route: { type: 'home' } })
  for (const agent of [null, 'Shell', 'Explore', 'build', '']) {
    d.agent = agent
    assert.equal(await d.do({ do: 'send', text: 'hello' }), 'unsupported', `${agent}`)
  }
  d.agent = 'Build'
  for (const root of [undefined, node({}), screen('Build', node({}, field(), node({ plainText: 'Plan' })))]) {
    Object.defineProperty(d.context.renderer, 'root', { value: root, configurable: true })
    assert.equal(await d.do({ do: 'send', text: 'hello' }), 'unsupported')
  }
  assert.deepEqual(d.calls, [])

  // Changed while the session is made.
  const e = await opencode(t, { route: { type: 'home' } })
  const environment = e.context.client.session.environment
  e.context.client.session.environment = async a => {
    e.agent = 'Plan'
    return environment(a)
  }
  assert.equal(await e.do({ do: 'send', text: 'hello' }), 'gone')
  assert.deepEqual(e.calls.map(([n]) => n), ['create', 'environment', 'remove'])
})

test('the terminal goes to the session made only from the home screen', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const prompt = c.context.client.session.prompt
  c.context.client.session.prompt = async a => {
    c.route = { type: 'session', sessionID: 'b' }
    return prompt(a)
  }
  assert.equal(await c.do({ do: 'send', text: 'hello' }), undefined)
  await c.live(2)
  assert.deepEqual(c.route, { type: 'session', sessionID: 'b' })
})

test('a session that could not be read is looked for again', async t => {
  const c = await opencode(t)
  c.route = { type: 'session', sessionID: 'late' }
  await until('it asked', () => c.synced.includes('late'))
  c.sessions.set('late', { id: 'late', location: { directory: '/w' } })
  await c.live(2)
  assert.equal(c.h.said.findLast(m => m.t === 'begin').session.id, 'late')
})

test('a session is told again when it is taken back to an earlier message', async t => {
  const c = await opencode(t)
  c.rows.a = [{ id: 'u1', type: 'user', text: 'stays', time: { created: 1 } }, { id: 'u2', type: 'user', text: 'goes', time: { created: 2 } }]
  let n = 1
  for (const [what, revert, told] of [['staged', { messageID: 'u2' }, ['stays']], ['cleared', undefined, ['stays', 'goes']], ['committed', { messageID: 'u2' }, ['stays']]]) {
    c.sessions.get('a').revert = revert
    c.happens(`session.revert.${what}`, { sessionID: 'a' })
    await c.live(++n)
    const at = c.h.said.findLastIndex(m => m.t === 'begin')
    assert.deepEqual(c.h.said.slice(at).filter(m => m.t === 'event' && m.event.kind === 'message').map(m => m.event.text), told)
  }
})

// Planted: what a request is about is still being asked for when the terminal goes to another session.
test('a card that comes too late for its session is not shown', async t => {
  const c = await opencode(t)
  let go
  const gate = new Promise(r => { go = r })
  let waits = false
  c.context.client.session.message.get = async () => {
    waits = true
    await gate
    return answer('m-a', call('shell', { command: 'ls' }))
  }
  c.happens('permission.asked', request('p1', 'a'))
  await until('it asked', () => waits)
  await sleep(300)
  c.route = { type: 'session', sessionID: 'b' }
  await c.live(2)
  go()
  c.happens('session.renamed', { sessionID: 'b', title: 'after it' })
  await until('what came after', () => c.h.said.some(m => m.t === 'title' && m.title === 'after it'))
  await sleep(100)
  assert.deepEqual(c.events('approval'), [])
})

test('a file is the one named from the folder of the session that asks', async t => {
  const c = await opencode(t)
  c.sessions.get('kid').location = { directory: '/elsewhere' }
  c.rows = { a: [], kid: [answer('m-kid', call('read', { path: '/elsewhere/f' }))] }
  c.happens('permission.asked', request('p1', 'kid', { action: 'read', resources: ['f'] }))
  const card = await until('the card', () => c.events('approval')[0])
  assert.deepEqual([card.name, card.input], ['Read', { file_path: '/elsewhere/f' }])
})
