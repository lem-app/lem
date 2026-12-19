// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The mod under a stand-in for Claude Code: what it sends, and that nothing of Lem's holds it.
import assert from 'node:assert/strict'
import { test } from 'node:test'

let loaded = 0

// claude is a session: hooks by name, the rows of its conversation, and the helper's two ends.
async function claude(o = {}) {
  const hooks = {}
  // A module of its own a session, as each has in Claude Code.
  const { register } = await import(`../claude/lem-agent/hooks/register.js?${++loaded}`)
  register((name, f) => { hooks[name] = f })
  const pieces = []
  let read
  const c = { sent: [], opened: 0, closed: 0, reads: 0, sending: 0, most: 0, waits: [], state: { status: 'idle' }, rows: [], agents: {}, id: 's1', inHook: false, fromHook: 0 }
  c.say = p => (read ? (read(p), (read = null)) : pieces.push(p))
  c.hear = m => c.say({ stream: 'stdout', text: JSON.stringify(m) + '\n' })
  const $ = {
    clock: { after: (ms, f) => c.waits.push(ms) && setTimeout(f, o.fast ? ms / 1000 : ms).unref(), sleep: ms => new Promise(r => setTimeout(r, ms).unref()) },
    process: {
      open: async () => {
        c.opened++
        if (o.noHelper) throw new Error('no such program')
        return { token: 't', pid: 1 }
      },
      read: () => (pieces.length ? Promise.resolve(pieces.shift()) : new Promise(r => { read = r })),
      close: async () => { c.closed++ },
      send: async ({ text }) => {
        c.most = Math.max(c.most, ++c.sending)
        if (c.inHook) c.fromHook++
        for (const l of text.split('\n')) if (l) c.sent.push(JSON.parse(l))
        await (o.hung ? new Promise(() => {}) : c.taking)
        c.sending--
      },
    },
    session: {
      id: async () => c.id, version: async () => ({ version: '2.1.353' }), cwd: async () => '/w', model: async () => 'm1',
      info: async () => ({ state: c.state }),
      messages: async a => {
        if (a && a.agentId) return c.agents[a.agentId] || { deny: 'no' }
        c.reads++
        if (c.reading) await c.reading
        return c.rows
      },
    },
  }
  c.run = async (name, e, result) => {
    c.inHook = true
    const r = hooks[name]($, e, async x => (typeof result === 'function' ? result(x) : result ?? x))
    c.inHook = false
    return r
  }
  c.step = async (e, chunks) => {
    const out = []
    const g = hooks['turn.step']($, e, async function* () { yield* chunks; return { stopReason: 'end_turn' } })
    let r
    while (!(r = await g.next()).done) out.push(r.value)
    return { out, value: r.value }
  }
  c.stepHook = (e, next) => hooks['turn.step']($, e, next)
  c.start = async () => {
    await c.run('session.start', { cwd: '/w', surface: 'terminal', isInteractive: true })
    await settled()
  }
  c.link = async (n = 1) => {
    c.hear({ t: 'linked', n })
    await settled()
  }
  c.events = () => c.sent.filter(m => m.t === 'event').map(m => m.event)
  return c
}

const settled = () => new Promise(r => setTimeout(r, 20))

test('the history is sent first, a subagent’s behind its call', async () => {
  const c = await claude()
  c.rows = [
    { role: 'user', text: 'hello', toolUses: [], uuid: 'u1' },
    { role: 'user', text: '<system-reminder>x</system-reminder>', toolUses: [], uuid: 'u2' },
    { role: 'assistant', text: 'hi', toolUses: [{ tool_use_id: 'toolu_1', tool: 'Agent', input: { prompt: 'p' }, text: 'done', agentId: 'ag1' }], uuid: 'a1' },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_1' }], uuid: 'u3' },
  ]
  c.agents.ag1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'toolu_2', tool: 'Agent', input: {}, agentId: 'ag2' }], uuid: 'b1' }]
  c.agents.ag2 = [{ role: 'assistant', text: 'deep', toolUses: [], uuid: 'd1' }]
  await c.start()
  await c.link(3)
  assert.deepEqual(c.sent[0], { t: 'begin', n: 3, session: { agent: 'claude-code', version: '2.1.353', id: 's1', cwd: '/w' }, cut: false })
  assert.deepEqual(c.sent.at(-1), { t: 'live' })
  assert.deepEqual(c.events().map(e => [e.kind, e.id, e.agent]), [
    ['message', 'u1', undefined], ['message', 'a1', undefined], ['tool', 'toolu_1', undefined],
    ['tool', 'toolu_2', 'toolu_1'], ['message', 'd1', 'toolu_2'], ['result', 'toolu_1', undefined], ['state', undefined, undefined],
  ])
})

test('a turn is sent as it happens and goes through unchanged', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  c.sent.length = 0
  await c.run('session.append', { door: 'prompt', uuid: 'u9', origin: { kind: 'composer' }, message: { type: 'user', content: [{ type: 'text', text: 'do it' }] } })
  await c.run('session.append', { door: 'attachment', uuid: 'u8', origin: { kind: 'engine' }, message: { type: 'attachment', content: [{ type: 'text', text: 'hidden' }] } })
  const chunks = [
    { kind: 'engine', ref: 1 }, { kind: 'thinking', index: 0, text: 'hm' }, { kind: 'text', index: 1, text: 'a' }, { kind: 'text', index: 1, text: 'b' },
    { kind: 'tool', index: 2, id: 'toolu_5', name: 'Edit' }, { kind: 'input', index: 2, json: '{}' }, { kind: 'stop', stopReason: 'tool_use', usage: null },
  ]
  const { out, value } = await c.step({ turnId: 't1', index: 0, model: 'm2' }, chunks)
  assert.deepEqual(out, chunks)
  assert.deepEqual(value, { stopReason: 'end_turn' })
  const res = { result: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'], extra: 1 }] }, text: 'ok' }
  const call = { tool: 'Edit', tool_use_id: 'toolu_5', file_path: '/w/a', requestMeta: { a: 'b' }, consent: 'yes' }
  assert.equal(await c.run('tool.call', call, e => (assert.equal(e, call), res)), res)
  await c.run('session.state', { status: 'waiting', waitingFor: 'permission prompt' })
  await settled()
  assert.deepEqual(c.events().map(({ at, ...e }) => e), [
    { kind: 'message', id: 'u9', role: 'user', text: 'do it', done: true, source: 'terminal' },
    { kind: 'message', id: 't1.0.0', role: 'thinking', text: 'hm', done: false },
    { kind: 'message', id: 't1.0.0', role: 'thinking', text: 'hm', done: true },
    { kind: 'message', id: 't1.0.1', role: 'assistant', text: 'a', done: false },
    { kind: 'delta', id: 't1.0.1', text: 'b' },
    { kind: 'message', id: 't1.0.1', role: 'assistant', text: 'ab', done: true },
    { kind: 'tool', id: 'toolu_5', name: 'Edit', state: 'writing' },
    { kind: 'tool', id: 'toolu_5', name: 'Edit', input: { file_path: '/w/a' }, state: 'running' },
    { kind: 'result', id: 'toolu_5', state: 'done', text: 'ok', patch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] },
    { kind: 'state', status: 'waiting', waiting_for: 'permission', model: 'm2' },
  ])
  // An interrupt cancels what a hook started itself.
  assert.equal(c.fromHook, 0)
})

test('a message typed into a running turn is shown as typed', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  await c.run('prompt.submit', { text: 'and this', turnId: 't', origin: { kind: 'composer' } })
  const row = text => ({ door: 'delivery', uuid: 'q1', origin: { kind: 'composer' }, message: { type: 'attachment', name: 'queued_command', content: [{ type: 'text', text }] } })
  await c.run('session.append', row('<system-reminder>a file changed</system-reminder>'))
  // What others put in the conversation is not the user's, though it holds the same words.
  const other = row('and this is a notice')
  await c.run('session.append', { ...other, uuid: 'n1', origin: { kind: 'task-notification' } })
  await c.run('session.append', { ...other, uuid: 'n2', message: { ...other.message, name: 'nested_memory' } })
  await c.run('session.append', row('<system-reminder>The user sent a new message:\nand this\n</system-reminder>'))
  await settled()
  assert.deepEqual(c.events().filter(e => e.role === 'user').map(e => [e.id, e.text, e.source]), [['q1', 'and this', 'terminal']])
})

test('steps of two subagents at once are told apart, and one not known is its own', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  c.sent.length = 0
  await c.run('agent.spawn', { tool_use_id: 'toolu_a' }, { agentId: 'A' })
  await c.run('agent.spawn', { tool_use_id: 'toolu_b', parentAgentId: 'A' }, { agentId: 'B' })
  await c.run('agent.spawn', { tool_use_id: '' }, { agentId: 'A' })
  for (const agentId of ['A', 'B', 'C/1']) await c.step({ turnId: 't' + agentId, index: 0, agentId }, [{ kind: 'text', index: 0, text: 'x' }])
  await settled()
  assert.deepEqual([...new Set(c.events().map(e => e.agent))], ['toolu_a', 'toolu_b', 'C-1'])
})

test('a link made in the middle of a turn has what the history does not', async () => {
  const c = await claude()
  await c.start()
  await c.step({ turnId: 't0', index: 0 }, [{ kind: 'text', index: 0, text: 'whole' }])
  let go
  const turn = c.step({ turnId: 't1', index: 0 }, (async function* () {
    yield { kind: 'text', index: 0, text: 'half' }
    await new Promise(r => { go = r })
    yield { kind: 'text', index: 0, text: ' more' }
  })())
  await settled()
  c.rows = [{ role: 'assistant', text: 'whole', toolUses: [], uuid: 'w' }]
  await c.link()
  assert.deepEqual(c.events().filter(e => e.kind === 'message').map(e => [e.id, e.text, e.done]), [['w', 'whole', true], ['t1.0.0', 'half', false]])
  go()
  await turn
  await settled()
  assert.equal(c.events().at(-1).text, 'half more')
})

test('a tool an interrupt left is stopped, and a cleared session begins anew', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  const never = c.run('tool.call', { tool: 'Bash', tool_use_id: 'toolu_x', command: 'sleep' }, () => new Promise(() => {}))
  void never
  await c.run('turn.complete', { turnId: 't', isAborted: true })
  await settled()
  assert.equal(c.events().at(-1).state, 'stopped')
  c.id = 's2'
  await c.run('session.load', { messages: [] }, { id: 's2' })
  await settled()
  const b = c.sent.filter(m => m.t === 'begin')
  assert.equal(b.at(-1).session.id, 's2')
  assert.equal(c.sent.at(-1).t, 'live')
})

// Planted: Lem is not there, or takes nothing. Every hook answers at once all the same.
for (const [what, o] of [['no helper', { noHelper: true }], ['a helper that takes nothing', { hung: true }], ['never linked', {}]]) {
  test(`Claude never waits: ${what}`, async () => {
    const c = await claude(o)
    await c.start()
    if (what !== 'never linked') await c.link()
    const began = performance.now()
    for (let i = 0; i < 200; i++) {
      await c.run('session.state', { status: 'busy' })
      await c.step({ turnId: 't' + i, index: 0 }, [{ kind: 'text', index: 0, text: 'x'.repeat(60000) }, { kind: 'text', index: 0, text: 'y'.repeat(60000) }])
      assert.deepEqual(await c.run('tool.call', { tool: 'Bash', tool_use_id: 'i' + i }, { text: 'ok' }), { text: 'ok' })
      await c.run('turn.complete', { turnId: 't' + i })
    }
    assert.ok(performance.now() - began < 2000)
    if (what !== 'a helper that takes nothing') assert.equal(c.sent.length, 0)
  })
}

test('a fault in the mod is not Claude’s', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  const res = { get text() { throw new Error('planted') } }
  assert.equal(await c.run('tool.call', { tool: 'Bash', tool_use_id: 'x' }, res), res)
  await c.run('session.append', { uuid: 'x' })
})

test('what does not fit is cut', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  await c.run('tool.call', { tool: 'Write', tool_use_id: 'w', content: 'x'.repeat(70000) }, { text: 'y'.repeat(70000) })
  await settled()
  const [t, r] = c.events().slice(-2)
  assert.ok(t.cut && t.input === undefined && r.cut && r.text.length === 65536)
})

test('only a session someone types in at a terminal', async () => {
  const c = await claude()
  await c.run('session.start', { cwd: '/w', surface: null, isInteractive: false })
  await settled()
  assert.equal(c.opened, 0)
})

for (const [what, text, size] of [['long', 'x', 5000], ['of many bytes a character', '\u4e2d', 1800], ['of many items', 'x', 1]]) {
  test(`of a history ${what} the newest part is told, once`, async () => {
    const c = await claude()
    c.rows = Array.from({ length: 4090 }, (_, i) => ({ role: 'assistant', text: text.repeat(size) + i, toolUses: [], uuid: 'u' + i }))
    await c.start()
    await c.link()
    await new Promise(r => setTimeout(r, 1200))
    assert.equal(c.reads, 1)
    assert.deepEqual(c.sent.filter(m => m.t === 'begin').map(m => m.cut), [true])
    assert.equal(c.sent.at(-1).t, 'live')
    const told = c.events().filter(e => e.kind === 'message')
    assert.equal(told.at(-1).id, 'u4089')
    const size_ = told.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0)
    assert.ok(told.length <= 4000 && size_ <= 4 << 20, `${told.length} items, ${size_} bytes`)
    assert.ok(told.length === 4000 || size_ > 3.9 * (1 << 20), `${told.length} items, ${size_} bytes`)
  })
}

test('what another tool calls a patch is none', async () => {
  const c = await claude()
  const good = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a'] }
  const bad = [{ ...good, lines: undefined }, { ...good, oldStart: '1' }, { ...good, newLines: 1.5 }, { ...good, lines: [1] }, null, 'x']
  c.rows = [{ role: 'assistant', text: '', uuid: 'a', toolUses: bad.map((h, i) => ({ tool_use_id: 't' + i, tool: 'mcp__x__y', input: {}, text: 'ok', result: { structuredPatch: [good, h] } })) }]
  await c.start()
  await c.link()
  assert.equal(c.sent.at(-1).t, 'live')
  assert.deepEqual(c.events().filter(e => e.kind === 'result').map(e => e.patch), bad.map(() => undefined))
})

test('a helper that writes without end is closed, and no other started', async () => {
  const c = await claude()
  await c.start()
  for (let i = 0; i < 5; i++) c.say({ stream: 'stdout', text: 'x'.repeat(20000) })
  await settled()
  assert.deepEqual([c.closed, c.opened], [1, 1])
})

test('what changed while the history was read is not told as it was before', async () => {
  const c = await claude()
  await c.start()
  let go
  c.reading = new Promise(r => { go = r })
  await c.link()
  await c.run('session.state', { status: 'waiting', waitingFor: 'permission prompt' })
  go()
  await settled()
  assert.deepEqual(c.events().at(-1), { kind: 'state', status: 'waiting', waiting_for: 'permission' })
})

// Planted: the helper takes nothing for a long time. What waits for it is bounded, and the
// session is told anew once it goes on.
test('what waits for the helper is bounded', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  let go
  c.taking = new Promise(r => { go = r })
  for (let i = 0; i < 130; i++) await c.run('tool.call', { tool: 'Bash', tool_use_id: 'i' + i, command: 'x'.repeat(30000) }, { text: '\u4e2d'.repeat(30000) })
  c.taking = undefined
  c.sent.length = 0
  go()
  await new Promise(r => setTimeout(r, 1200))
  const size = Buffer.byteLength(JSON.stringify(c.sent))
  assert.ok(size < 9 << 20, `${size} bytes`)
  assert.equal(c.sent.filter(m => m.t === 'begin').length, 1)
  assert.equal(c.sent.at(-1).t, 'live')
})

test('only the last items are kept', async () => {
  const c = await claude()
  await c.start()
  for (let i = 0; i < 300; i++) await c.run('tool.call', { tool: 'Bash', tool_use_id: 'i' + i }, { text: 'ok' })
  await c.link()
  const kept = c.events().filter(e => e.kind === 'tool')
  assert.ok(kept.length <= 50 && kept.at(-1).id === 'i299', `${kept.length}`)
})

test('a helper that cannot be started is tried four times', async () => {
  const c = await claude({ noHelper: true, fast: true })
  await c.start()
  await new Promise(r => setTimeout(r, 300))
  assert.equal(c.opened, 4)
})

test('a helper that links and dies is started again ever later', async () => {
  const c = await claude({ fast: true })
  await c.start()
  c.waits.length = 0
  for (let i = 1; i <= 6; i++) {
    await c.link(i)
    c.say({ exit: { code: 1 } })
    await new Promise(r => setTimeout(r, 60))
  }
  assert.deepEqual(c.waits.filter(ms => ms), [4000, 8000, 16000, 30000, 30000, 30000])
  assert.equal(c.opened, 7)
})

test('one send at a time', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  for (let i = 0; i < 20; i++) {
    c.taking = new Promise(r => setTimeout(r, 5))
    await c.run('tool.call', { tool: 'Bash', tool_use_id: 'i' + i }, { text: 'ok' })
    await new Promise(r => setTimeout(r, 1))
  }
  await settled()
  assert.equal(c.most, 1)
})

test('a response given up half way is given up below as well', async () => {
  const c = await claude()
  await c.start()
  let ended = false
  const g = c.stepHook({ turnId: 't', index: 0 }, async function* () {
    try {
      yield { kind: 'text', index: 0, text: 'a' }
      yield { kind: 'text', index: 0, text: 'b' }
    } finally {
      ended = true
    }
  })
  await g.next()
  await g.return()
  assert.ok(ended)
})

test('after a link has ended nothing is sent until there is another', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  c.hear({ t: 'unlinked' })
  await settled()
  c.sent.length = 0
  await c.run('session.state', { status: 'busy' })
  await settled()
  assert.deepEqual(c.sent, [])
  await c.link(2)
  assert.deepEqual([c.sent[0].t, c.sent[0].n, c.sent.at(-1).t], ['begin', 2, 'live'])
})

test('a history that another overtook is not told', async () => {
  const c = await claude()
  await c.start()
  let go
  c.reading = new Promise(r => { go = r })
  await c.link()
  c.reading = undefined
  c.id = 's2'
  await c.run('session.load', { messages: [] }, { id: 's2' })
  await settled()
  go()
  await settled()
  assert.deepEqual(c.sent.filter(m => m.t === 'begin').map(m => m.session.id), ['s2'])
})

test('a patch that does not fit is left out', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  await c.run('tool.call', { tool: 'Edit', tool_use_id: 'e' }, { text: 'ok', result: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+' + 'x'.repeat(70000)] }] } })
  await settled()
  const e = c.events().at(-1)
  assert.ok(e.kind === 'result' && e.patch === undefined && e.cut)
})
