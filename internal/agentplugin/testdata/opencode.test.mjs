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
import { join, resolve } from 'node:path'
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

// field is where OpenCode's prompt is typed.
const field = () => ({ plainText: '', isDestroyed: false, setText(text) { this.plainText = text } })

// opencode is a terminal of OpenCode's that shows a session, and the one server's events.
async function opencode(t, o = {}) {
  const h = await helper(t)
  const sessions = new Map(Object.entries({
    a: { id: 'a', title: 'The one shown', agent: 'build', model: { providerID: 'p', id: 'm' }, location: { directory: '/w' } },
    kid: { id: 'kid', parentID: 'a', location: { directory: '/w' } },
    b: { id: 'b', title: 'Another', location: { directory: '/w' } },
    bkid: { id: 'bkid', parentID: 'b', location: { directory: '/w' } },
  }))
  const c = { h, sessions, calls: [], rows: {}, server: {}, forms: {}, permissions: {}, waits: {}, status: {}, listeners: new Set(), route: o.route ?? { type: 'session', sessionID: 'a' }, synced: [], field: field(), mode: 'base', taken: [],
    known: [],
    agents: [{ id: 'build', mode: 'primary' }, { id: 'general', mode: 'subagent' }, { id: 'mine', mode: 'primary' }, { id: 'plan', mode: 'primary' }] }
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
        agent: { list: () => c.known, sync: async () => void (c.known = c.agents), invalidate() {} }, config: { sync: none, invalidate() {} },
        model: { list: () => [{ providerID: 'p', id: 'm', name: 'M', limit: { context: 1000 } }, { providerID: 'q', id: 'x', name: 'X' }], sync: none, invalidate() {} }, provider: { list: () => [{ id: 'p' }], sync: none, invalidate() {} },
      },
    },
    client: {
      plugin: { list: async () => ({ data: [{ id: 'builtin' }] }) },
      message: { list: async ({ sessionID }) => ({ data: [...(c.server[sessionID] ?? c.rows[sessionID] ?? [])].reverse(), cursor: {} }) },
      permission: { reply: did('permission') },
      session: {
        prompt: did('prompt', { id: 'in' }), interrupt: did('interrupt', { interrupted: true }), command: did('command'),
        switchAgent: did('agent'), switchModel: did('model'), message: { get: did('message', { content: [] }) }, form: { reply: did('form') }, inbox: { update: did('inbox') },
      },
    },
    ui: { router: { current: () => c.route, }, model: { current: () => ({ providerID: 'p', modelID: 'm' }) }, slot: claim => { claim.render(c.shell = { mode: 'normal' }) } },
    keymap: { mode: { current: () => c.mode }, dispatch: id => c.pressed(id) },
  }
  c.context = context
  context.renderer = { get currentFocusedEditor() { return c.field } }
  // What OpenCode does with a message that is sent: takes it, and goes to a session made for it.
  c.pressed = id => {
    assert.equal(id, 'prompt.submit')
    c.taken.push(c.field.plainText)
    c.field.setText('')
  }
  c.goes = (rows = [{ id: 'u', type: 'user', text: 'hello', time: { created: 1 } }]) => {
    c.sessions.set('made', { id: 'made', location: { directory: '/w' }, time: { created: Date.now() } })
    c.rows.made = rows
    c.route = { type: 'session', sessionID: 'made' }
  }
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
    'their_tool': { path: 'f' }, constructor: { x: 1 },
  }
  const values = v => Object.values(v).map(x => JSON.stringify(x))
  for (const [name, given] of Object.entries(inputs)) {
    for (const input of [given, { ...given, surprise: 'rm -rf' }, JSON.parse(JSON.stringify(given).replace('{', '{"__proto__":{"evil":1},'))]) {
      const t = translate(name, input)
      for (const v of values(input)) assert.ok(values(t.input).includes(v), `${name}: ${v} is not in ${JSON.stringify(t)}`)
    }
  }
  assert.deepEqual(translate('edit', { path: 'f', oldString: 'a', newString: 'b' }), { name: 'Edit', input: { file_path: 'f', old_string: 'a', new_string: 'b' } })
  const patch = { patchText: '*** Begin Patch\n*** Update File: a\n*** End Patch' }
  assert.deepEqual(translate('patch', patch), { name: 'Edit', input: patch })
  for (const read of DRAWN.Edit) assert.deepEqual(translate('patch', { ...patch, [read]: 'decoy' }), { name: 'Edit', input: { 'as the agent gave it': { ...patch, [read]: 'decoy' } } })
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
  // An element with nothing in it or around it, which takes whatever is done to it: how the page puts a
  // call on the screen is no matter here.
  const bare = { firstChild: null, lastChild: null, nextSibling: null, parentNode: null, childNodes: [], children: [], appendChild: x => x }
  const element = () => new Proxy({ ...bare, dataset: {} }, { get: (own, k) => (k in own ? own[k] : k === 'classList' ? element() : () => undefined) })
  // What is around the view has all that is asked of it.
  const any = () => new Proxy(() => {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => '' : any()), apply: any })
  const was = globalThis.document
  globalThis.document = { createElement: element, createTextNode: element, createDocumentFragment: element }
  t.after(() => { globalThis.document = was })
  const view = Object.create(AgentView.prototype, { host: { value: any() }, panel: { value: any() }, model: { value: { session: { cwd: '/w' }, running: new Set(['i']) } }, tells: { value: unit => unit.items }, keep: { value() {} }, decides: { value: false }, lanes: { value: new Map() }, items: { value: unit => unit.items }, empty: { value: () => false } })
  const drawn = (name, value) => {
    const read = new Set()
    const note = k => (typeof k === 'string' && read.add(k), value(k))
    const input = new Proxy({}, { get: (_, k) => note(k), has: (_, k) => note(k) !== undefined, getOwnPropertyDescriptor: (_, k) => void note(k) })
    const item = { kind: 'approval', id: 'i', name, input, state: 'running', text: '', patch: null, plan: null, reason: '', choices: [] }
    askedLabel(item)
    view.fold({ kind: 'tool', ids: ['i'], el: element(), form: null, opened: true, items: [item] }, [item])
    for (const state of ['running', 'done', 'failed']) {
      const one = { ...item, kind: 'tool', state }
      view.run({ el: element(), form: null, opened: true, open: new Set(['i']), items: state === 'done' ? [one, { ...one, id: 'j' }] : [one] })
    }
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
    name: 'Patch', input: {
      resources: ['secret', 'f'], changes: [{ file: 'secret', status: 'deleted', diff: ['-a'] }, { file: 'f', status: 'modified', diff }],
      'as the agent gave it': { patchText: 'given', resources: ['f'] },
    },
  })
  const moved = card('patch', { patchText: 'given' }, ['old', 'new'], [file('new', patch)])
  assert.deepEqual([moved.name, moved.input['removed by a move'], moved.input['as the agent gave it']], ['Patch', ['old'], { patchText: 'given' }])
  assert.equal(card('patch', { patchText: 'given' }, ['f', 'g'], [file('f', patch), { file: 'g', status: 'modified' }]).name, 'edit')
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

// The metadata is as OpenCode 2.6.7's patch tool makes it: a moved file under its new name alone, and
// one that is only moved without a hunk.
const patched = {
  status: 'completed', content: [{ type: 'text', text: 'Success. Updated the following files:\nM a\nA b\nD c\nM new\nM same' }],
  metadata: { files: [
    { file: 'a', status: 'modified', additions: 1, deletions: 1, patch: 'Index: /w/a\n===\n--- /w/a\n+++ /w/a\n@@ -1,1 +1,1 @@\n-x\n+y\n' },
    { file: 'b', status: 'added', additions: 1, deletions: 0, patch: '--- /w/b\n+++ /w/b\n@@ -0,0 +1,1 @@\n+x\n' },
    { file: 'c', status: 'deleted', additions: 0, deletions: 1, patch: '--- /w/c\n+++ /w/c\n@@ -1,1 +0,0 @@\n-x\n' },
    { file: 'new', status: 'modified', additions: 1, deletions: 1, patch: '--- /w/old\n+++ /w/old\n@@ -1,1 +1,1 @@\n-x\n+y\n' },
    { file: 'same', status: 'modified', additions: 0, deletions: 0, patch: '--- /w/was\n+++ /w/was\n' },
  ] },
}
const patchedFiles = [['a', ['-x', '+y']], ['b', ['+x']], ['c', ['-x']], ['new', ['-x', '+y']], ['same', undefined]]

// edits is each edit that worked as the page has it, by the last that was told of its item. No call is
// left running.
function edits(events) {
  const items = new Map()
  for (const e of events) {
    if (e.kind === 'tool') items.set(e.id, { ...e })
    else if (e.kind === 'result') Object.assign(items.get(e.id), { state: e.state, patch: e.patch })
  }
  assert.deepEqual([...items.values()].filter(i => i.state === 'running'), [])
  return [...items.values()].filter(i => i.name === 'Edit' && i.state === 'done').map(i => [i.input.file_path, i.patch?.flatMap(h => h.lines)])
}

test('each file of a patch is an edit, as it happens and in what is told of before', async t => {
  const c = await opencode(t)
  const input = { patchText: 'given' }
  // As long as an id may be: those of the other files are not cut to the same one.
  const id = 'c'.repeat(200)
  const does = (type, more) => c.happens(`session.tool.${type}`, { sessionID: 'a', assistantMessageID: 'm', id, ...more })
  does('input.started', { name: 'patch' })
  does('called', { input })
  does('success', patched)
  await c.flush()
  assert.deepEqual(edits(c.events()), patchedFiles)
  assert.equal(new Set(c.events('tool').map(e => e.name)).size, 1)

  c.rows.b = [answer('m', { ...call('patch', input, id), state: { ...patched, input } })]
  c.route = { type: 'session', sessionID: 'b' }
  await c.live(2)
  assert.deepEqual(edits(c.h.said.slice(c.h.said.findLastIndex(m => m.t === 'begin')).filter(m => m.t === 'event').map(m => m.event)), patchedFiles)
})

// The pieces are as OpenCode 2.6.7 gives them, in a session in /w: a moved file has its new name, and its
// old path in the diff. told: which of them are, by their place. OpenCode may have gone to another folder
// than the session's: more is then told than need be, and nothing is left out.
test('what a patch did to a file is told once, and no piece with a part of its own is left out', async t => {
  const c = await opencode(t)
  let folder = '/w'
  const piece = (status, file, from = file) => ({ file, status, patch: `Index: ${resolve(folder, from)}\n===\n--- ${resolve(folder, from)}\n+++ ${resolve(folder, from)}\n` })
  const change = file => piece('modified', file)
  const add = file => piece('added', file)
  const gone = file => piece('deleted', file)
  const move = (from, to) => piece('modified', to, from)
  for (const [what, pieces, told] of [
    ['changed twice', [change('a'), change('b'), change('a')], [0, 1]],
    ['added, changed', [add('a'), change('a')], [0]],
    ['changed, deleted, added', [change('a'), gone('a'), add('a')], [0]],
    ['deleted, added, changed', [gone('a'), add('a'), change('a')], [0, 1]],
    ['changed twice, deleted', [change('a'), change('a'), gone('a')], [0, 1, 2]],
    ['changed twice, moved', [change('a'), change('a'), move('a', 'z')], [0, 1, 2]],
    ['changed, moved, the old name added', [change('a'), move('a', 'z'), add('a')], [0, 1]],
    ['changed, moved, the old name added and moved too', [change('a'), move('a', 'z'), add('a'), move('a', 'y')], [0, 1, 2, 3]],
    ['moved, changed', [move('a', 'z'), change('z')], [0]],
    ['moved, changed, moved on', [move('a', 'z'), change('z'), move('z', 'y')], [0, 1, 2]],
    ['moved, changed, the old name added', [move('a', 'z'), change('z'), add('a')], [0, 2]],
    ['moved up, changed, the old name added', [move('sub/a', 'a'), change('a'), add('sub/a')], [0, 2]],
    ['changed twice, moved up', [change('sub/a'), change('sub/a'), move('sub/a', 'a')], [0, 1, 2]],
    ['changed twice, one of its name moved', [change('a'), change('a'), move('sub/a', 'z')], [0, 2]],
    ['changed twice, moved, outside the folder', [change('../a'), change('../a'), move('../a', '../z')], [0, 1, 2]],
    ['changed twice, outside the folder', [change('../a'), change('../a')], [0]],
    ['two moved to one name, moved on', [move('a', 'z'), move('b', 'z'), move('z', 'y')], [0, 1, 2]],
    ['moved in from above, changed, moved on', [move('../a', 'a'), change('a'), move('a', 'z')], [0, 1, 2]],
    ['changed, another moved onto it, added', [change('a'), move('sub/a', 'a'), add('a')], [0, 1]],
    ...(folder = '/elsewhere', [
      ['elsewhere, changed twice', [change('a'), change('a')], [0, 1]],
      ['elsewhere, changed twice, moved', [change('a'), change('a'), move('a', 'z')], [0, 1, 2]],
    ]),
  ]) {
    const does = (type, more) => c.happens(`session.tool.${type}`, { sessionID: 'a', assistantMessageID: 'm', id: what, ...more })
    const before = c.events().length
    does('input.started', { name: 'patch' })
    does('success', { ...patched, metadata: { files: pieces.map((p, n) => ({ ...p, patch: `${p.patch}@@ -1,1 +1,1 @@\n-${n}\n+x\n` })) } })
    await c.flush()
    assert.deepEqual(edits(c.events().slice(before)), told.map(n => [pieces[n].file, [`-${n}`, '+x']]), what)
  }
})

test('the files of a subagent\'s patch are the subagent\'s', async t => {
  const c = await opencode(t)
  const does = (type, more) => c.happens(`session.tool.${type}`, { sessionID: 'kid', assistantMessageID: 'm', id: 'c1', ...more })
  does('input.started', { name: 'patch' })
  does('success', patched)
  await c.flush()
  assert.deepEqual(edits(c.events()), patchedFiles)
  assert.deepEqual(new Set(c.events('tool').map(e => e.agent)), new Set(['kid']))
})

// Planted: a patch whose result names a file by no text, and another tool with a patch's result.
test('only a patch is told by its files, and only where each has a name', async t => {
  const c = await opencode(t)
  const [a, b] = patched.metadata.files
  for (const [id, name, files] of [['c1', 'patch', [a, { ...b, file: 7 }]], ['c2', 'their_tool', [a, b]]]) {
    const does = (type, more) => c.happens(`session.tool.${type}`, { sessionID: 'a', assistantMessageID: 'm', id, ...more })
    does('input.started', { name })
    does('success', { ...patched, metadata: { files } })
  }
  await c.flush()
  assert.deepEqual(c.events('tool').map(e => [e.id, e.name]), [['m:c1', 'Edit'], ['m:c2', 'their_tool']])
  assert.deepEqual(c.events('result').map(e => [e.id, e.state]), [['m:c1', 'done'], ['m:c2', 'done']])
})

test('a patch that fails is no edit', async t => {
  const c = await opencode(t)
  const does = (type, more) => c.happens(`session.tool.${type}`, { sessionID: 'a', assistantMessageID: 'm', id: 'c1', ...more })
  does('input.started', { name: 'patch' })
  does('called', { input: { patchText: 'given' } })
  does('failed', { error: { type: 'unknown', message: 'patch verification failed: no such line' } })
  await c.flush()
  assert.deepEqual(edits(c.events()), [])
  assert.deepEqual(c.events('result').map(e => [e.state, e.text]), [['failed', 'patch verification failed: no such line']])

  c.rows.b = [answer('m', { ...call('patch', { patchText: 'given' }), state: { ...patched, status: 'error', input: { patchText: 'given' }, error: { type: 'permission.rejected', message: 'no' } } })]
  c.route = { type: 'session', sessionID: 'b' }
  await c.live(2)
  const told = c.h.said.slice(c.h.said.findLastIndex(m => m.t === 'begin')).filter(m => m.t === 'event').map(m => m.event)
  assert.deepEqual(edits(told), [])
  assert.deepEqual(told.filter(e => e.kind === 'result').map(e => e.state), ['refused'])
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

test('the home screen has a session of its own, and sends a first message itself', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const { session, can } = c.h.said.find(m => m.t === 'begin')
  assert.deepEqual([session.id, can], ['home', ['send']])
  for (const no of [{ do: 'queue', text: 'x' }, { do: 'send', text: 'x', files: ['/f'] }, { do: 'set', model: 'p/m' }]) assert.equal(await c.do(no), 'unsupported')
  const pressed = c.pressed
  c.pressed = id => {
    pressed(id)
    c.goes()
    // The clock goes on before the plugin has the word back.
    for (const made = Date.now(); Date.now() <= made;);
  }
  assert.equal(await c.do({ do: 'send', text: 'hello' }), undefined)
  await c.live(2)
  const begun = c.h.said.findLast(m => m.t === 'begin')
  assert.deepEqual([begun.session.id, c.events('message').map(m => [m.text, m.source])], ['made', [['hello', 'lem']]])
  assert.deepEqual([c.taken, c.calls], [['hello'], []])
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
  for (const mode of ['plan', 'mine', 'Mine', 'General', 'constructor']) assert.equal(await c.do({ do: 'set', mode }), 'unsupported')
  assert.equal(await c.do({ do: 'command', name: 'other' }), 'unsupported')
  assert.deepEqual(c.calls, [])
  assert.equal(await c.do({ do: 'set', model: 'p/m' }), undefined)
  assert.equal(await c.do({ do: 'command', name: 'review', args: '--x "$(id)"' }), undefined)
  assert.equal(await c.do({ do: 'command', name: 'sk', args: 'now' }), undefined)
  assert.deepEqual(c.calls.map(([n]) => n), ['model', 'command', 'prompt'])
  assert.deepEqual(c.calls[1][1], { sessionID: 'a', name: 'review', text: '--x "$(id)"' })
})

test('Build and Plan are set in the session shown, and followed when the terminal sets them', async t => {
  const c = await opencode(t)
  const modes = () => c.events('choices').at(-1)?.modes.map(m => m.name)
  const mode = () => c.events('state').at(-1).mode
  await until('the lists', modes)
  assert.deepEqual(modes(), ['Build', 'Plan'])
  assert.equal(await c.do({ do: 'set', mode: 'Plan' }), undefined)
  assert.deepEqual(c.calls, [['agent', { sessionID: 'a', agent: 'plan' }]])
  const picks = (sessionID, agent) => {
    c.sessions.get(sessionID).agent = agent
    c.happens('session.agent.selected', { sessionID, agent })
  }
  picks('a', 'plan')
  await until('Plan', () => mode() === 'Plan')
  const told = c.events('state').length
  picks('b', 'build')
  picks('kid', 'build')
  // Chosen as a step of the agent before it began.
  c.happens('session.step.started', { sessionID: 'a', agent: 'build', model: { providerID: 'p', id: 'm' } })
  await c.flush()
  assert.deepEqual(c.events('state').slice(told).filter(s => s.mode !== 'Plan'), [])

  for (const plan of [{ mode: 'primary', hidden: true }, { mode: 'subagent' }]) {
    c.agents = [{ id: 'build', mode: 'primary' }, { id: 'plan', ...plan }]
    c.happens('agent.updated', {})
    await until('Build alone', () => modes().join() === 'Build')
    assert.equal(await c.do({ do: 'set', mode: 'Plan' }), 'unsupported')
    c.agents = [{ id: 'build', mode: 'primary' }, { id: 'plan', mode: 'all' }]
    c.happens('agent.updated', {})
    await until('both again', () => modes().join() === 'Build,Plan')
  }
  assert.equal(c.calls.length, 1)
})

// Planted: other agents under ids that would read as OpenCode's two in the page: by a hidden character,
// by a letter of another script, and by an end that the page cuts off.
test('only the agents build and plan are called Build and Plan', async t => {
  const c = await opencode(t)
  for (const [id, shown] of [
    ['build', 'Build'], ['plan', 'Plan'], ['mine', 'mine'], ['Build', '“Build”'], ['Plan', '“Plan”'], [' Plan\u200b', '“ Plan\u200b”'], ['PLAN', '“PLAN”'],
    ['Plan\ufe0f', '“Plan\ufe0f”'], ['\u0420lan', '“\u0420lan”'], [`Plan${' '.repeat(80)}mine`, `“Plan${' '.repeat(80)}mine”`], ['team/re-view_2.1', 'team/re-view_2.1'],
  ]) {
    c.sessions.get('a').agent = id
    c.happens('session.agent.selected', { sessionID: 'a', agent: id })
    await c.flush()
    assert.equal(c.events('state').at(-1).mode, shown)
  }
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

// Planted: what the person has typed, and a screen where Enter sends no message.
test('a first message is sent only from an empty field of the home screen', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  c.field.setText('my own')
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'invalid')
  assert.equal(c.field.plainText, 'my own')
  c.field.setText('')
  const { field, context } = c
  const model = context.ui.model.current
  for (const [what, set, back] of [
    ['a dialog', () => { c.mode = 'modal' }, () => { c.mode = 'base' }],
    ['a shell command', () => { c.shell.mode = 'shell' }, () => { c.shell.mode = 'normal' }],
    ['the field of a session', () => { c.shell.sessionID = 'b' }, () => { delete c.shell.sessionID }],
    ['no field', () => { c.field = null }, () => { c.field = field }],
    ['no model', () => { context.ui.model.current = () => undefined }, () => { context.ui.model.current = model }],
    ['no folder yet', () => { context.location = undefined }, () => { context.location = { directory: '/w' } }],
  ]) {
    set()
    assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unsupported', what)
    back()
  }
  for (const text of ['/new', ' /exit', 'exit', 'quit ', ':q']) assert.equal(await c.do({ do: 'send', text }), 'unsupported', text)
  assert.deepEqual(c.taken, [])

  // Between two looks at the route the plugin still takes it for the home screen.
  let looks = 0
  context.ui.router.current = () => (++looks && { type: 'home' })
  const seen = looks
  await until('a look', () => looks > seen)
  context.ui.router.current = () => ({ type: 'session', sessionID: 'b' })
  assert.notEqual(await c.do({ do: 'send', text: 'hello' }), undefined)
  assert.deepEqual(c.taken, [])
})

// Planted: a field that changes the text, an Enter that does nothing, a session that is not made, and
// a person who goes to an older one.
test('a first message that OpenCode does not take is not left in its field', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const setText = c.field.setText
  c.field.setText = function (text) { setText.call(this, text && text + '!') }
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unsupported')
  assert.deepEqual([c.taken, c.field.plainText], [[], ''])
  c.field.setText = setText
  const pressed = c.pressed
  c.pressed = () => {}
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unsupported')
  assert.equal(c.field.plainText, '')

  c.pressed = id => {
    pressed(id)
    c.goes()
    c.context.client.message.list = async () => { throw new Error('not made') }
    setTimeout(() => {
      c.route = { type: 'home' }
      c.field = field()
      c.field.setText('hello')
    }, 500)
  }
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'failed')
  assert.equal(c.field.plainText, '')

  c.sessions.get('b').time = { created: 1 }
  c.pressed = id => (pressed(id), c.route = { type: 'session', sessionID: 'b' })
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unknown')
})

// Planted: a second message while the first is on its way.
test('a first message is sent once its session has it, and one at a time', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  c.h.say({ t: 'do', conv: c.conv(), do: { id: 'one', do: 'send', text: 'hello' } })
  assert.equal(await c.do({ do: 'send', text: 'again' }), 'busy')
  c.goes([])
  await sleep(500)
  assert.deepEqual([c.taken, c.h.said.filter(m => m.re === 'one'), c.h.said.filter(m => m.t === 'begin').length], [['hello'], [], 1])
  c.goes()
  assert.equal((await until('its outcome', () => c.h.said.find(m => m.re === 'one'))).code, undefined)
})

// Planted: a server that has no plugins yet, lists as they were before it had, and a folder chosen
// afterwards, which is as new to it.
test('the home screen is told once OpenCode knows what it chooses from, and in the folder chosen', async t => {
  let plugins = []
  const asked = []
  const c = await opencode(t, { route: { type: 'home' }, silent: true, change: ({ data: { location }, client }) => {
    client.plugin.list = async ({ location }) => (asked.push(location.directory), { data: plugins })
    for (const kind of ['agent', 'model', 'provider', 'config']) {
      location[kind].invalidate = () => asked.push(kind)
      location[kind].sync = async () => void asked.push(`${kind} anew`)
    }
  } })
  const looks = n => {
    const from = asked.length
    return until('it asks', () => asked.length >= from + n)
  }
  await looks(2)
  assert.deepEqual([c.h.said, new Set(asked)], [[], new Set(['/w'])])
  plugins = [{ id: 'builtin' }]
  await c.live()
  assert.deepEqual(asked.slice(-8).sort(), ['agent', 'agent anew', 'config', 'config anew', 'model', 'model anew', 'provider', 'provider anew'])

  plugins = []
  c.context.location = { directory: '/other' }
  await looks(2)
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unsupported')
  plugins = [{ id: 'builtin' }]
  await c.live(2)
  assert.equal(c.h.said.findLast(m => m.t === 'begin').session.cwd, '/other')
  assert.deepEqual(c.taken, [])

  // Another server is as new.
  plugins = []
  c.happens('server.connected', {})
  await looks(2)
  assert.equal(await c.do({ do: 'send', text: 'hello' }), 'unsupported')
})

// Planted: OpenCode's event stream opens while the session for a first message is being made. The
// engine drops the outcome of what was asked before a new start.
test('the home screen is not told again as OpenCode connects', async t => {
  const c = await opencode(t, { route: { type: 'home' } })
  const pressed = c.pressed
  c.pressed = id => {
    pressed(id)
    c.happens('server.connected', {})
    c.goes()
  }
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
