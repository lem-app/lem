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
  // A hook may be given a matcher before it.
  register((name, ...a) => {
    if (o.refuse && o.refuse.includes(name)) throw new Error(`no such event: ${name}`)
    hooks[name] = a.at(-1)
  })
  const pieces = []
  let read
  const c = { ran: [], configSet: [], lists: 0, submitted: [], aborted: [], submits: async a => ({ text: a.text }), sent: [], opened: 0, closed: 0, reads: 0, sending: 0, most: 0, waits: [], state: { status: 'idle' }, rows: [], agents: {}, id: 's1', inHook: false, fromHook: 0, holds: 0, released: 0 }
  c.say = p => (read ? (read(p), (read = null)) : pieces.push(p))
  c.hear = m => c.say({ stream: 'stdout', text: JSON.stringify(m) + '\n' })
  const $ = {
    clock: { after: (ms, f) => c.waits.push(ms) && setTimeout(f, o.fast ? ms / 1000 : ms).unref(), sleep: ms => new Promise(r => setTimeout(r, o.fast ? ms / 1000 : ms).unref()) },
    process: {
      open: async a => {
        // The mod's own wait for an answer, which is not the helper.
        if (a.argv[0] === '/bin/cat') {
          if (o.noHold) throw new Error('no such program')
          return { token: 'hold' + ++c.holds, pid: 2 }
        }
        c.opened++
        if (o.noHelper) throw new Error('no such program')
        return { token: 't', pid: 1 }
      },
      read: ({ token }) => (token !== 't' ? new Promise(() => {}) : pieces.length ? Promise.resolve(pieces.shift()) : new Promise(r => { read = r })),
      close: async ({ token }) => { if (token === 't') c.closed++; else c.released++ },
      send: async ({ text }) => {
        c.most = Math.max(c.most, ++c.sending)
        if (c.inHook) c.fromHook++
        for (const l of text.split('\n')) if (l) c.sent.push(JSON.parse(l))
        await (o.hung ? new Promise(() => {}) : c.taking)
        c.sending--
      },
    },
    prompt: { submit: a => (c.submitted.push(a), c.submits(a)) },
    turn: { abort: async a => { c.aborted.push(a.turnId); if (c.noAbort) throw new Error('no turn is running') } },
    command: {
      list: async () => (c.lists++, c.listing ? c.listing.then(() => c.commands) : c.commands),
      run: async a => {
        c.ran.push(a)
        if (c.runFails) throw new Error('no command named /' + a.command)
        return {}
      },
    },
    config: {
      list: async () => c.config,
      set: async a => {
        c.configSet.push(a)
        if (c.setThrows) throw new Error('gone')
        const row = c.config.find(r => r.key === a.key)
        return row && row.options.includes(a.value) ? { value: a.value } : { deny: 'takes one of: ' + row.options.join(', ') }
      },
    },
    state: { get: async ref => (assert.deepEqual(ref, { plugin: 'engine', key: 'mode' }), { value: c.mode, version: 1 }) },
    session: {
      id: async () => c.id, version: async () => ({ version: '2.1.353' }), cwd: async () => '/w', model: async () => c.model || 'm1',
      usage: async () => c.usage,
      info: async () => ({ state: c.state }),
      messages: async a => {
        if (a && a.agentId) return c.agents[a.agentId] || { deny: 'no' }
        c.reads++
        if (c.reading) await c.reading
        return c.rows
      },
    },
  }
  c.hooks = hooks
  c.$ = $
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
    { role: 'user', text: '[A message from Lem was left out: it was for the conversation before this one]', toolUses: [], uuid: 'u4' },
    { role: 'assistant', text: 'hi', toolUses: [{ tool_use_id: 'toolu_1', tool: 'Agent', input: { prompt: 'p' }, text: 'done', agentId: 'ag1' }], uuid: 'a1' },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_1' }], uuid: 'u3' },
  ]
  c.agents.ag1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'toolu_2', tool: 'Agent', input: {}, agentId: 'ag2' }], uuid: 'b1' }]
  c.agents.ag2 = [{ role: 'assistant', text: 'deep', toolUses: [], uuid: 'd1' }]
  await c.start()
  await c.link(3)
  assert.deepEqual(c.sent[0], { t: 'begin', n: 3, session: { agent: 'claude-code', version: '2.1.353', id: 's1', cwd: '/w' }, conv: 1, can: ['send', 'queue', 'interrupt', 'attach', 'decide', 'set', 'command'], cut: false })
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
  for (let i = 0; i < 5; i++) c.say({ stream: 'stdout', text: 'x'.repeat(300000) })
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
  assert.deepEqual(c.events().at(-1), { kind: 'state', status: 'waiting', waiting_for: 'permission', model: 'm1' })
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

// --- what the user asks for in Lem ---

async function acting(o) {
  const c = await claude(o)
  await c.start()
  await c.link()
  c.sent.length = 0
  c.do = (id, how, text, conv = 1) => c.hear({ t: 'do', conv, do: { do: how, id, text } })
  c.outcomes = () => c.sent.filter(m => m.t === 'outcome').map(m => [m.re, m.ok, m.code])
  c.queue = () => (c.events().filter(e => e.kind === 'state').at(-1).queue || []).map(q => [q.id, q.text])
  return c
}

test('a message goes to Claude as the user’s bare words, once, and is ok when taken', async () => {
  const c = await acting()
  const go = []
  c.submits = a => new Promise(r => go.push(() => r({ text: a.text })))
  c.do('p1', 'send', ' two  spaces\n<b>')
  c.do('p2', 'queue', 'later')
  await settled()
  assert.deepEqual(c.submitted, [{ text: ' two  spaces\n<b>', asUser: true, wait: false }, { text: 'later', asUser: true }])
  assert.deepEqual(c.outcomes(), [])
  assert.deepEqual(c.queue(), [['p2', 'later']])
  go[0]()
  await settled()
  assert.deepEqual(c.outcomes(), [['p1', true, undefined]])
  // What waits is still told when Claude says how it stands.
  await c.run('session.state', { status: 'busy' })
  await settled()
  assert.deepEqual(c.queue(), [['p2', 'later']])
  go[1]()
  await settled()
  assert.deepEqual(c.outcomes(), [['p1', true, undefined], ['p2', true, undefined]])
  assert.deepEqual(c.queue(), [])
  assert.equal(c.submitted.length, 2)
  assert.equal(c.fromHook, 0)
})

test('what Claude does not take is never said to be sent', async () => {
  const c = await acting()
  for (const [i, [drop, code]] of [
    ['the session was stopped and nobody has sent input since', 'stopped'], ['the prompt was removed from the queue before it ran', 'stopped'],
    ['a hook said no', 'failed'], [null, 'unknown'],
  ].entries()) {
    c.submits = async () => { if (drop === null) throw new Error('x'); return { drop } }
    c.do('p' + i, i % 2 ? 'queue' : 'send', 'x')
    await settled()
    assert.deepEqual(c.outcomes().at(-1), ['p' + i, false, code])
  }
  c.do('cmd', 'send', ' /clear')
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['cmd', false, 'unsupported'])
  assert.equal(c.submitted.length, 4)
})

test('an interrupt stops the main turn that runs, and says when there is none', async () => {
  const c = await acting()
  c.do('i1', 'interrupt')
  await c.run('turn.start', { turnId: 'sub', agentId: 'A', text: '' })
  await settled()
  c.do('i2', 'interrupt')
  await settled()
  assert.deepEqual([c.outcomes(), c.aborted], [[['i1', false, 'gone'], ['i2', false, 'gone']], []])
  // One runs that began before the mod was loaded.
  await c.run('session.state', { status: 'busy' })
  c.do('i0', 'interrupt')
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['i0', false, 'failed'])
  await c.run('session.state', { status: 'idle' })
  await c.run('turn.start', { turnId: 't1', text: 'x' })
  await c.run('turn.complete', { turnId: 'sub', agentId: 'A' })
  c.do('i3', 'interrupt')
  await settled()
  assert.deepEqual([c.outcomes().at(-1), c.aborted], [['i3', true, undefined], ['t1']])
  c.noAbort = true
  c.do('i4', 'interrupt')
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['i4', false, 'failed'])
  await c.run('turn.complete', { turnId: 't1' })
  c.do('i5', 'interrupt')
  await settled()
  assert.deepEqual([c.outcomes().at(-1), c.aborted.length], [['i5', false, 'gone'], 2])
})

// Planted: the conversation is cleared, or left for another, after the user pressed. What was
// meant for the one before is not done in the next.
test('what was asked in one conversation is not done in the next', async () => {
  const c = await acting()
  await c.run('session.load', { messages: [] }, async () => { c.do('p1', 'send', 'x'); await settled(); return { id: 's2' } })
  c.do('p2', 'send', 'x')
  await settled()
  assert.deepEqual([c.outcomes(), c.submitted], [[['p1', false, 'gone'], ['p2', false, 'gone']], []])
  assert.equal(c.sent.findLast(m => m.t === 'begin').conv, 2)
  c.do('p3', 'send', 'x', 2)
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['p3', true, undefined])
})

// Planted: /clear while messages wait in Claude, which keeps them and takes them in the next
// conversation. Their words do not get there; a turn of nothing else is stopped, and one with
// other words in it goes on.
test('a message that waited past the end of its conversation is left out of the next', async () => {
  const c = await acting()
  const go = []
  c.submits = a => new Promise(r => go.push(() => r({ text: a.text })))
  const lem = { kind: 'plugin', name: 'lem-agent', asUser: true }
  const append = async (uuid, text, more) => {
    let kept
    await c.run('session.append', { door: 'prompt', uuid, origin: lem, message: { type: 'user', content: [{ type: 'text', text }] }, ...more }, x => (kept = x, x))
    return kept.message.content[0].text
  }
  c.do('p1', 'queue', 'same')
  c.do('p2', 'send', 'into')
  c.do('p3', 'queue', 'SECRET')
  c.do('p4', 'queue', 'changed')
  await settled()
  // Taken before the end: it was in its own conversation.
  assert.equal(await append('u1', 'same'), 'same')
  await c.run('turn.start', { turnId: 't1', text: 'same' })
  assert.deepEqual(c.aborted, [])
  const told = c.sent.length
  await c.run('session.load', { messages: [] }, { id: 's2' })
  await settled()
  assert.deepEqual(c.sent.slice(told).filter(m => m.t !== 'event').map(m => m.re || m.t).slice(0, 4), ['p2', 'p3', 'p4', 'begin'])
  // Claude has not answered for the one it took yet.
  assert.deepEqual(c.queue(), [['p1', 'same']])
  c.do('p5', 'queue', 'SECRET', 2)
  await settled()
  assert.match(await append('u2', '', { door: 'delivery', message: { type: 'attachment', name: 'queued_command', content: [{ type: 'text', text: 'The user sent: into' }] } }), /left out/)
  assert.match(await append('u3', 'SECRET'), /left out/)
  assert.match(await append('u4', 'CHANGED by another'), /left out/)
  await c.run('turn.start', { turnId: 't2', text: 'x' })
  assert.deepEqual(c.aborted, ['t2'])
  assert.equal(await append('u5', 'SECRET'), 'SECRET')
  await c.run('turn.start', { turnId: 't3', text: 'SECRET' })
  for (const g of go) g()
  await settled()
  const late = ['p2', 'p3', 'p4'].map(id => [id, false, 'gone'])
  assert.deepEqual(c.outcomes(), [...late, ['p1', true, undefined], ['p5', true, undefined]])
  c.do('p6', 'queue', 'late', 2)
  await settled()
  await c.run('session.load', { messages: [] }, { id: 's3' })
  assert.match(await append('u6', 'late'), /left out/)
  assert.equal(await append('u7', 'typed', { origin: { kind: 'composer' } }), 'typed')
  await c.run('turn.start', { turnId: 't4', text: 'typed' })
  await settled()
  assert.deepEqual(c.aborted, ['t2'])
  assert.deepEqual([...new Set(c.events().filter(e => e.role === 'user').map(e => e.text))], ['same', 'SECRET', 'typed'])
})

// The user sends again what was left out: a running turn takes it before the one that waits for its
// end, though that came first.
test('a message sent again after its conversation ended is the one a running turn takes', async () => {
  const c = await acting()
  const go = {}
  c.submits = a => new Promise(r => { go[a.wait === false ? 'send' : 'queue'] = () => r({ text: a.text }) })
  const append = async (door, uuid, text) => {
    let kept
    const m = door === 'delivery' ? { type: 'attachment', name: 'queued_command' } : { type: 'user' }
    await c.run('session.append', { door, uuid, origin: { kind: 'plugin', name: 'lem-agent', asUser: true }, message: { ...m, content: [{ type: 'text', text }] } }, x => (kept = x, x))
    return kept.message.content[0].text
  }
  c.do('old', 'queue', 'SAME')
  await settled()
  await c.run('session.load', { messages: [] }, { id: 's2' })
  await c.run('turn.start', { turnId: 't1', text: 'typed' })
  await settled()
  c.do('new', 'send', 'SAME', 2)
  await settled()
  assert.equal(await append('delivery', 'u1', 'The user sent: SAME'), 'The user sent: SAME')
  go.send()
  await settled()
  assert.match(await append('prompt', 'u2', 'SAME'), /left out/)
  await c.run('turn.start', { turnId: 't2', text: 'SAME' })
  go.queue()
  await settled()
  assert.deepEqual(c.aborted, ['t2'])
  assert.deepEqual(c.outcomes(), [['old', false, 'gone'], ['new', true, undefined]])
  assert.deepEqual([...new Set(c.events().filter(e => e.role === 'user').map(e => e.id + ' ' + e.text))], ['u1 SAME'])
})

test('only so many messages wait', async () => {
  const c = await acting()
  c.submits = () => new Promise(() => {})
  for (let i = 0; i < 33; i++) c.do('p' + i, 'queue', 'x'.repeat(2000))
  await settled()
  assert.deepEqual([c.submitted.length, c.outcomes()], [32, [['p32', false, 'busy']]])
  assert.ok(c.queue().length === 32 && c.queue()[0][1].length === 1000)
})

test('a message from Lem is shown as one, also in a running turn, and another’s is not', async () => {
  const c = await acting()
  c.submits = () => new Promise(() => {})
  c.do('p1', 'send', 'yes')
  c.do('p2', 'send', 'yes please')
  await settled()
  const row = (uuid, name, text) => ({ door: 'delivery', uuid, origin: { kind: 'plugin', name, asUser: true }, message: { type: 'attachment', name: 'queued_command', content: [{ type: 'text', text }] } })
  await c.run('session.append', row('d1', 'lem-agent', '<system-reminder>The user sent:\nyes please\n</system-reminder>'))
  await c.run('session.append', row('d2', 'lem-agent', '<system-reminder>The user sent:\nyes\n</system-reminder>'))
  await c.run('session.append', row('d3', 'other', 'yes'))
  const prompt = (uuid, name) => ({ door: 'prompt', uuid, origin: { kind: 'plugin', name, asUser: true }, message: { type: 'user', content: [{ type: 'text', text: 'hi' }] } })
  await c.run('session.append', prompt('u1', 'lem-agent'))
  await c.run('session.append', prompt('u2', 'another'))
  await settled()
  assert.deepEqual(c.events().filter(e => e.role === 'user').map(e => [e.id, e.text, e.source]), [['d1', 'yes please', 'lem'], ['d2', 'yes', 'lem'], ['u1', 'hi', 'lem'], ['u2', 'hi', 'other']])
})

test('Claude’s summary is not the user’s message', async () => {
  const c = await acting()
  const row = (uuid, type, text, o) => ({ door: 'compaction', uuid, origin: { kind: 'engine' }, message: { type, content: [{ type: 'text', text }], ...o } })
  await c.run('session.append', row('k0', 'user', 'kept'))
  await c.run('session.append', row('b', 'system', 'Conversation compacted', { name: 'compact_boundary' }))
  await c.run('session.append', { ...row('k1', 'user', 'another’s'), agentId: 'A' })
  await c.run('session.append', row('s', 'user', 'This session is being continued'))
  await c.run('session.append', row('k2', 'user', '<local-command-stdout>Compacted</local-command-stdout>'))
  await settled()
  assert.deepEqual(c.events().filter(e => e.kind === 'message').map(e => [e.id, e.role, e.source]), [['s', 'summary', undefined]])
  c.rows = [{ role: 'user', text: 'This session is being continued', toolUses: [], uuid: 's' }, { role: 'user', text: 'mine', toolUses: [], uuid: 'u' }]
  c.sent.length = 0
  await c.link(2)
  assert.deepEqual([...new Set(c.events().filter(e => e.kind === 'message').map(e => e.id + ' ' + e.role))], ['s summary', 'u user'])
})

// Planted: the helper hangs. Only one that has said it is alive is held to it.
for (const [what, alive, closed] of [['hangs', true, 1], ['of before, that never says it is alive', false, 0]]) {
  test(`a helper that ${what}`, async () => {
    const c = await claude({ fast: true })
    await c.start()
    await c.link()
    for (let i = 0; i < 12; i++) {
      if (alive) c.hear({ t: 'alive' })
      await new Promise(r => setTimeout(r, 10))
    }
    assert.equal(c.closed, 0)
    // A busy computer looks less often than it should.
    for (let i = 0; i < (closed ? 1000 : 15) && !c.closed; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(c.closed > 0, closed === 1)
  })
}

// What the session has, as Claude Code gives it.
function steering(c) {
  c.commands = [{ name: 'compact', description: 'Clear the history but keep a summary', source: 'builtin' }, { name: 'zz', description: '', source: 'user', plugin: 'x' }]
  c.config = [
    { key: 'theme', kind: 'choice', value: 'dark', options: ['dark', 'light'] },
    { key: 'model', kind: 'choice', value: 'Default (recommended)', options: ['default', 'sonnet', 'opus'] },
    { key: 'permissionMode', kind: 'choice', value: 'auto', options: ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk'] },
  ]
  c.mode = 'auto'
  c.usage = { startedAt: 1, context: { window: 1000000 }, rateLimits: [] }
}

test('what the session has is sent whole on a link, then only what changed', async () => {
  const c = await claude()
  steering(c)
  await c.start()
  await c.link()
  const has = () => c.events().filter(e => e.kind === 'commands' || e.kind === 'choices' || e.kind === 'state' && e.mode)
  assert.deepEqual(has(), [
    { kind: 'commands', commands: [{ name: 'compact', description: 'Clear the history but keep a summary' }, { name: 'zz', description: '' }] },
    { kind: 'choices', models: [{ name: 'default', label: 'default' }, { name: 'sonnet', label: 'sonnet' }, { name: 'opus', label: 'opus' }],
      // The settings' modes are new sessions' default, and none is offered.
      modes: [] },
    // No context before the conversation's first answer.
    { kind: 'state', status: 'idle', model: 'm1', mode: 'auto' },
  ])
  c.sent.length = 0
  // Shift+Tab in the terminal.
  c.mode = 'default'
  await c.run('state.set', { plugin: 'engine', key: 'mode', value: 'default', previous: 'auto' })
  await settled()
  assert.deepEqual(c.events(), [{ kind: 'state', status: 'idle', model: 'm1', mode: 'default' }])
  c.sent.length = 0
  // /model, and an answer that filled some of the window.
  c.model = 'claude-sonnet-5-5'
  c.usage = { startedAt: 1, context: { tokens: 76000, window: 200000, percent: 38 }, rateLimits: [] }
  await c.run('config.set', { key: 'model', value: 'sonnet' }, { value: 'sonnet' })
  await settled()
  assert.deepEqual(c.events(), [{ kind: 'state', status: 'idle', model: 'claude-sonnet-5-5', mode: 'default', context: { used: 76000, max: 200000 } }])
  // A state Claude tells keeps them.
  await c.run('session.state', { status: 'busy' })
  assert.deepEqual(c.events().at(-1), { kind: 'state', status: 'busy', model: 'claude-sonnet-5-5', mode: 'default', context: { used: 76000, max: 200000 } })
  c.sent.length = 0
  // A command made in the middle of the session, seen at the turn's end; the lists are sent whole.
  c.commands = [...c.commands, { name: 'mine', description: 'Made now', source: 'user' }]
  await c.run('turn.complete', { turnId: 't' })
  await settled()
  assert.deepEqual(c.events().map(e => [e.kind, e.commands && e.commands.map(x => x.name)]), [['commands', ['compact', 'zz', 'mine']]])
  // A new link has all of it again.
  c.sent.length = 0
  await c.link(2)
  assert.deepEqual(c.events().filter(e => e.kind !== 'state').map(e => e.kind), ['commands', 'choices'])
})

test('lists Claude may change unannounced are looked at again', async () => {
  const c = await claude({ fast: true })
  steering(c)
  await c.start()
  await c.link()
  c.sent.length = 0
  c.config = [{ key: 'model', options: ['haiku'] }]
  for (let i = 0; i < 200 && !c.events().length; i++) await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(c.events(), [{ kind: 'choices', models: [{ name: 'haiku', label: 'haiku' }], modes: [] }])
})

// Planted: lists past what the engine takes would end the link; what cannot be sent whole and
// true is left out.
test('what the session has is held to the engine’s bounds', async () => {
  const c = await claude()
  steering(c)
  c.commands = [
    { name: 'a'.repeat(257), description: 'a name past its bound' }, { name: 'é'.repeat(129), description: 'in bytes' }, { name: '', description: 'none' },
    { description: 'no name' }, null, { name: 'ok', description: 'd'.repeat(5000) }, { name: 'nod' },
    ...Array.from({ length: 1200 }, (_, i) => ({ name: 'c' + i, description: 'x' })),
  ]
  c.config = [{ key: 'model', options: [...Array.from({ length: 70 }, (_, i) => 'm' + i), 'x'.repeat(300)] }, { key: 'permissionMode', options: 'plan' }]
  c.mode = 'm'.repeat(300)
  c.usage = { context: { tokens: -1, window: 10 } }
  await c.start()
  await c.link()
  const [commands, choices, state] = ['commands', 'choices', 'state'].map(k => c.events().findLast(e => e.kind === k))
  assert.equal(commands.commands.length, 1000)
  assert.deepEqual(commands.commands.slice(0, 3), [{ name: 'ok', description: 'd'.repeat(300) }, { name: 'nod', description: '' }, { name: 'c0', description: 'x' }])
  assert.equal(choices.models.length, 64)
  assert.deepEqual(choices.modes, [])
  assert.equal(state.mode, undefined)
  assert.equal(state.context, undefined)
  // One line is at most 1 MiB.
  c.commands = Array.from({ length: 1000 }, (_, i) => ({ name: 'n'.repeat(250) + i, description: 'é'.repeat(300) }))
  await c.run('command.run', { command: 'reload-plugins', args: '' }, { text: '' })
  await settled()
  const line = JSON.stringify(c.sent.at(-1))
  assert.equal(c.sent.at(-1).event.kind, 'commands')
  assert.ok(Buffer.byteLength(line) < 1 << 20, `${Buffer.byteLength(line)} bytes`)
})

test('an older Claude without these says nothing of them', async () => {
  const c = await claude()
  await c.start()
  await c.link()
  assert.deepEqual(c.events().map(e => e.kind), ['state'])
})

// Planted: an older Claude Code that knows none of these events; slices 1 and 2 work as before.
test('a Claude that refuses the newer hooks still has the rest of the mod', async () => {
  const c = await claude({ refuse: ['state.set', 'config.set', 'command.run'] })
  steering(c)
  await c.start()
  await c.link()
  assert.deepEqual(c.events().filter(e => e.kind !== 'state').map(e => e.kind), ['commands', 'choices'])
  await c.run('session.append', { door: 'prompt', uuid: 'u9', origin: { kind: 'composer' }, message: { type: 'user', content: [{ type: 'text', text: 'do it' }] } })
  c.hear({ t: 'do', conv: 1, do: { do: 'send', id: 'a1', text: 'hello' } })
  await settled()
  assert.deepEqual(c.submitted, [{ text: 'hello', asUser: true, wait: false }])
  assert.ok(c.sent.some(m => m.t === 'outcome' && m.re === 'a1' && m.ok))
  assert.ok(c.events().some(e => e.kind === 'message' && e.id === 'u9'))
})

test('one look at a time, and one more for all asked during it', async () => {
  const c = await claude()
  steering(c)
  await c.start()
  await c.link()
  const before = c.lists
  let go
  c.listing = new Promise(r => { go = r })
  c.commands = [{ name: 'first', description: '' }]
  for (let i = 0; i < 5; i++) await c.run('command.run', { command: 'x', args: '' }, { text: '' })
  await settled()
  assert.equal(c.lists - before, 1)
  c.commands = [{ name: 'last', description: '' }]
  go()
  await settled()
  assert.equal(c.lists - before, 2)
  // The newest list is the one that stands.
  assert.deepEqual(c.events().filter(e => e.kind === 'commands').at(-1).commands, [{ name: 'last', description: '' }])
})

test('a list measured as it goes on the line', async () => {
  const c = await claude()
  steering(c)
  // Each character is written as six on the line.
  c.commands = Array.from({ length: 1000 }, (_, i) => ({ name: 'n' + i, description: '\u0001'.repeat(300) }))
  await c.start()
  await c.link()
  const line = JSON.stringify(c.sent.find(m => m.event && m.event.kind === 'commands'))
  assert.ok(Buffer.byteLength(line) <= 512 * 1024 + 4096, `${Buffer.byteLength(line)} bytes`)
})

test('files go with a message as their paths after its words, as a terminal types a drop, and alone are a message', async () => {
  const c = await acting()
  c.submits = a => Promise.resolve({ text: a.text })
  const send = (id, text, files) => c.hear({ t: 'do', conv: 1, do: { do: 'send', id, ...(text === undefined ? {} : { text }), files } })
  send('f1', 'what is this?', ['/h/.lem/pasted/paste-20261220-190244.png'])
  send('f2', 'compare', ['/h/.lem/pasted/paste-1.png', '/w/a.txt'])
  send('f3', 'and', ["/w/my shot.png", "/w/it's!.txt", '/w/a\\b'])
  // As the engine sends it: no text member at all. Never a command: the first path is quoted.
  c.hear({ t: 'do', conv: 1, do: { do: 'queue', id: 'f4', files: ['/w/a.txt', '/w/b.txt'] } })
  send('f5', '  ', ['/w/my shot.png'])
  send('f6', 'look\n\n', ['/w/a.txt'])
  // A message that is a command stays one, whatever goes with it.
  send('f7', '/review', ['/w/a.txt'])
  await settled()
  assert.deepEqual(c.submitted.map(s => s.text), [
    'what is this? /h/.lem/pasted/paste-20261220-190244.png',
    'compare /h/.lem/pasted/paste-1.png /w/a.txt',
    "and '/w/my shot.png' '/w/it'\\''s'\\!'.txt' '/w/a'\\\\'b'",
    "'/w/a.txt' /w/b.txt",
    "'/w/my shot.png'",
    'look /w/a.txt',
  ])
  assert.deepEqual(c.outcomes().sort(), [['f1', true, undefined], ['f2', true, undefined], ['f3', true, undefined], ['f4', true, undefined],
    ['f5', true, undefined], ['f6', true, undefined], ['f7', false, 'unsupported']])
})

// --- what Claude asks the person ---

const CMD = { command: 'rm -rf build', description: 'Clean' }

async function asking(o) {
  const c = await acting(o)
  // Claude's own check, then its PermissionRequest beside the dialog it opens.
  c.check = (input = CMD, d = { decision: 'ask', reason: 'Asks first' }, e = {}) =>
    c.run('tool.check', { tool: e.tool || 'Bash', input, tool_use_id: e.id || 'toolu_1', approver: 'approver' in e ? e.approver : 'person' }, d)
  c.ask = (input = CMD, tool = 'Bash', signal) => {
    const stop = new AbortController()
    const next = async () => ({})
    next.signal = signal || stop.signal
    const r = c.hooks['classic.PermissionRequest'](c.$, { hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input, permission_mode: 'default' }, next)
    return { r, terminal: () => stop.abort() }
  }
  c.decide = (id, d, conv = 1) => c.hear({ t: 'do', conv, do: { do: 'decide', id, ...d } })
  c.cards = () => c.events().filter(e => e.kind === 'approval' || e.kind === 'question')
  return c
}

test('a card only for what Claude puts to a person, and the owner’s answer is Claude’s', { timeout: 10000 }, async () => {
  const c = await asking()
  // Allowed or refused by Claude itself, left to auto mode's classifier, or asked of nobody.
  await c.check(CMD, { decision: 'allow' })
  await c.check({ command: 'b' }, { decision: 'deny' })
  await c.check({ command: 'c' }, { decision: 'ask' }, { approver: undefined })
  for (const input of [CMD, { command: 'b' }, { command: 'c' }, { command: 'never checked' }]) {
    assert.deepEqual(await c.ask(input).r, {})
  }
  assert.deepEqual(c.cards(), [])
  assert.equal(c.holds, 0)
  await c.check()
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  assert.deepEqual({ ...card, at: undefined }, {
    kind: 'approval', id: card.id, at: undefined, tool: 'toolu_1', name: 'Bash', input: CMD, reason: 'Asks first', state: 'open', choices: ['allow', 'deny'],
  })
  assert.equal(c.holds, 1)
  c.decide('d1', { approval: card.id, allow: true })
  assert.deepEqual(await r, { decision: { behavior: 'allow' } })
  await settled()
  assert.deepEqual(c.outcomes(), [['d1', true, undefined]])
  assert.deepEqual(c.cards().slice(1).map(e => [e.state, e.by]), [['allowed', 'lem']])
  assert.equal(c.released, 1)
  // Answered once.
  c.decide('d2', { approval: card.id, allow: false })
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['d2', false, 'gone'])
})

test('the terminal answers first: the card goes, and Lem’s answer after it is refused', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  const { r, terminal } = c.ask()
  await settled()
  const [card] = c.cards()
  terminal()
  // The hook gives no answer of its own: the terminal's stands.
  assert.deepEqual(await r, {})
  c.decide('d1', { approval: card.id, allow: true })
  await settled()
  assert.deepEqual(c.outcomes(), [['d1', false, 'gone']])
  assert.deepEqual(c.cards().map(e => e.state), ['open', 'gone'])
  assert.equal(c.released, 1)
})

test('a refusal with words, a plan given back, and answers in Claude’s form', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  let { r } = c.ask()
  await settled()
  c.decide('d1', { approval: c.cards().at(-1).id, allow: false, comment: 'Not that folder' })
  assert.deepEqual(await r, { decision: { behavior: 'deny', message: 'Not that folder' } })
  c.decide('x', { approval: 'none', allow: false })

  const plan = { plan: '# Plan\n1. A', planFilePath: '/p.md' }
  await c.check(plan, { decision: 'ask', reason: 'Exit plan mode?' }, { tool: 'ExitPlanMode', id: 'toolu_2' })
  ;({ r } = c.ask(plan, 'ExitPlanMode'))
  await settled()
  const card = c.cards().at(-1)
  assert.equal(card.plan, '# Plan\n1. A')
  c.decide('d2', { approval: card.id, allow: true, comment: 'and change B' })
  await settled()
  assert.deepEqual(c.outcomes().at(-1), ['d2', false, 'unsupported'])
  c.decide('d3', { approval: card.id, allow: true })
  assert.deepEqual(await r, { decision: { behavior: 'allow', updatedInput: plan } })

  const questions = [
    { question: 'Which?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] },
    { question: 'And?', header: 'More', multiSelect: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] },
  ]
  await c.check({ questions }, { decision: 'ask', reason: 'Answer questions?' }, { tool: 'AskUserQuestion', id: 'toolu_3' })
  ;({ r } = c.ask({ questions }, 'AskUserQuestion'))
  await settled()
  const q = c.cards().at(-1)
  assert.deepEqual(q.questions, [
    { question: 'Which?', header: 'Colour', multi: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: '' }] },
    { question: 'And?', header: 'More', multi: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] },
  ])
  for (const [i, answers] of [{ 'Which?': ['Red', 'Blue'], 'And?': ['A'] }, { 'Which?': ['Red'] }, { 'Which?': [' '], 'And?': ['A'] }].entries()) {
    c.decide('bad' + i, { question: q.id, answers })
    await settled()
    assert.deepEqual(c.outcomes().at(-1), ['bad' + i, false, 'invalid'])
  }
  c.decide('d4', { question: q.id, answers: { 'Which?': ['my own'], 'And?': ['A', 'B'] } })
  assert.deepEqual(await r, { decision: { behavior: 'allow', updatedInput: { questions, answers: { 'Which?': 'my own', 'And?': 'A, B' } } } })
  await settled()
  assert.deepEqual(c.outcomes().filter(o => o[0][0] === 'd' || o[0] === 'x'), [['d1', true, undefined], ['x', false, 'gone'], ['d2', false, 'unsupported'], ['d3', true, undefined], ['d4', true, undefined]])
  assert.deepEqual(c.cards().at(-1).answers, { 'Which?': ['my own'], 'And?': ['A', 'B'] })
})

test('an answer for another card, or of another kind, is refused', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  const { r, terminal } = c.ask()
  await settled()
  const [card] = c.cards()
  c.decide('a', { question: card.id, answers: { x: ['y'] } })
  c.decide('b', { approval: 'toolu_1', allow: true })
  c.decide('c', { approval: card.id, allow: true }, 2)
  await settled()
  assert.deepEqual(c.outcomes(), [['a', false, 'gone'], ['b', false, 'gone'], ['c', false, 'gone']])
  terminal()
  await r
})

// Planted: a call too large to show whole, one nested too deep, and a plan too long.
test('what cannot be shown whole is offered with no Allow', { timeout: 10000 }, async () => {
  const c = await asking()
  let deep = 1
  for (let i = 0; i < 40; i++) deep = { a: deep }
  for (const [tool, input] of [['Bash', { command: 'x'.repeat(70000) }], ['mcp__x__y', { deep }], ['ExitPlanMode', { plan: 'p'.repeat(140000) }]]) {
    await c.check(input, undefined, { tool })
    const { r } = c.ask(input, tool)
    await settled()
    const card = c.cards().at(-1)
    assert.deepEqual([card.choices, card.cut, card.plan], [['deny'], true, undefined])
    assert.ok(tool === 'ExitPlanMode' || card.input === undefined)
    c.decide('allow-' + tool, { approval: card.id, allow: true })
    await settled()
    assert.deepEqual(c.outcomes().at(-1), ['allow-' + tool, false, 'unsupported'])
    c.decide('deny-' + tool, { approval: card.id, allow: false })
    assert.deepEqual(await r, { decision: { behavior: 'deny', message: 'The user refused this.' } })
  }
})

test('a card goes with its link, and a link made later is not offered it', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  c.hear({ t: 'unlinked' })
  // The terminal's dialog alone answers it now.
  assert.deepEqual(await r, {})
  assert.equal(c.released, 1)
  c.sent.length = 0
  await c.link(2)
  assert.deepEqual(c.cards(), [])
  c.decide('d', { approval: card.id, allow: true })
  await settled()
  assert.deepEqual(c.outcomes(), [['d', false, 'gone']])
})

test('with no link, or one that hangs, Claude asks in the terminal as ever', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  c.hear({ t: 'unlinked' })
  await settled()
  assert.deepEqual(await c.ask().r, {})
  assert.equal(c.holds, 0)
  // A helper that takes nothing: the card waits for it, the dialog does not.
  const h = await asking({ hung: true })
  await h.check()
  const { r, terminal } = h.ask()
  await settled()
  terminal()
  assert.deepEqual(await r, {})
})

test('another hook’s answer stands', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  const next = async () => ({ decision: { behavior: 'deny', message: 'no' } })
  next.signal = new AbortController().signal
  assert.deepEqual(await c.hooks['classic.PermissionRequest'](c.$, { tool_name: 'Bash', tool_input: CMD }, next), { decision: { behavior: 'deny', message: 'no' } })
  assert.deepEqual(c.cards(), [])
})

test('a card’s id is of this loading of the mod alone', { timeout: 10000 }, async () => {
  const ids = []
  for (let i = 0; i < 2; i++) {
    // Two Claudes, or one reloaded, each with the first card of its first link.
    const c = await asking()
    await c.check()
    const { r, terminal } = c.ask()
    await settled()
    ids.push(c.cards()[0].id)
    terminal()
    await r
  }
  assert.match(ids[0], /^ask-[0-9a-f]{16}-1$/)
  assert.notEqual(ids[0], ids[1])
})

test('a call that runs takes its card with it, and a late answer is refused', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  // The terminal allowed it, and the hook was not let go.
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  await c.run('tool.call', { tool: 'Bash', tool_use_id: 'toolu_1', ...CMD }, { text: 'ok' })
  assert.deepEqual(await r, {})
  assert.equal(c.released, 1)
  assert.deepEqual(c.cards().map(e => e.state), ['open', 'gone'])
  c.decide('late', { approval: card.id, allow: false })
  await settled()
  assert.deepEqual(c.outcomes(), [['late', false, 'gone']])
})

test('a card waits for Lem only so long', { timeout: 10000 }, async () => {
  const c = await asking({ fast: true })
  await c.check()
  const { r } = c.ask()
  // Nothing answers, and no dialog may be there to.
  assert.deepEqual(await r, {})
  assert.deepEqual(c.cards().map(e => e.state), ['open', 'gone'])
  assert.equal(c.released, 1)
})

test('Claude’s let-go counts even when it comes as Lem answers', { timeout: 10000 }, async () => {
  // Let go before the hook began.
  const c = await asking()
  await c.check()
  const gone = new AbortController()
  gone.abort()
  const first = c.ask(CMD, 'Bash', gone.signal)
  assert.deepEqual(await first.r, {})
  // Let go as Lem's answer comes, its word on it still on the way.
  await c.check()
  let late = false
  const signal = { get aborted() { return late }, addEventListener() {} }
  const { r } = c.ask(CMD, 'Bash', signal)
  await settled()
  const card = c.cards().at(-1)
  late = true
  c.decide('d', { approval: card.id, allow: true })
  assert.deepEqual(await r, {})
  await settled()
  assert.deepEqual(c.outcomes(), [['d', false, 'gone']])
})

test('no card before the conversation was sent whole', { timeout: 10000 }, async () => {
  const c = await claude()
  await c.start()
  let read
  c.reading = new Promise(r => { read = r })
  await c.link()
  await c.run('tool.check', { tool: 'Bash', input: CMD, tool_use_id: 'toolu_1', approver: 'person' }, { decision: 'ask', reason: '' })
  const next = async () => ({})
  next.signal = new AbortController().signal
  assert.deepEqual(await c.hooks['classic.PermissionRequest'](c.$, { tool_name: 'Bash', tool_input: CMD }, next), {})
  assert.equal(c.holds, 0)
  read()
})

test('a question asked in a form past its bounds, a plan with nothing to read, a name too long: the terminal’s', { timeout: 10000 }, async () => {
  const c = await asking()
  const o = (label, description) => ({ label, description })
  const q = (question, options = [o('A', ''), o('B', '')], header = 'H') => ({ question, header, multiSelect: false, options })
  const forms = [
    ['questions', Array.from({ length: 17 }, (_, i) => q('Q' + i))],
    ['options', [q('Q', Array.from({ length: 33 }, (_, i) => o('o' + i, '')))]],
    ['twice', [q('Q'), q('Q')]],
    ['empty label', [q('Q', [o('', '')])]],
    ['long field', [q('Q'.repeat(4097))]],
    ['no options', [q('Q', [])]],
  ]
  for (const [, questions] of forms) {
    await c.check({ questions }, undefined, { tool: 'AskUserQuestion' })
    assert.deepEqual(await c.ask({ questions }, 'AskUserQuestion').r, {})
  }
  for (const [tool, input] of [['ExitPlanMode', { planFilePath: '/p.md' }], ['ExitPlanMode', { plan: 7 }], ['é'.repeat(129), { x: 1 }]]) {
    await c.check(input, undefined, { tool })
    assert.deepEqual(await c.ask(input, tool).r, {})
  }
  assert.deepEqual(c.cards(), [])
  assert.equal(c.holds, 0)
  // Within them, a card.
  await c.check({ x: 1 }, undefined, { tool: 'é'.repeat(128) })
  const { r, terminal } = c.ask({ x: 1 }, 'é'.repeat(128))
  await settled()
  assert.equal(c.cards().length, 1)
  terminal()
  await r
})

test('with no way to hold, a card still takes Lem’s answer', { timeout: 10000 }, async () => {
  const c = await asking({ noHold: true })
  await c.check()
  const { r } = c.ask()
  await settled()
  c.decide('d', { approval: c.cards()[0].id, allow: false })
  assert.deepEqual(await r, { decision: { behavior: 'deny', message: 'The user refused this.' } })
})

// Two layers keep a card to its link: unbind closes it as the link changes, and decide asks again.
test('a link made at once after another is not given the other’s card', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.check()
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  c.hear({ t: 'linked', n: 2 })
  c.decide('d', { approval: card.id, allow: true })
  await settled()
  assert.deepEqual(c.outcomes(), [['d', false, 'gone']])
  assert.deepEqual(await r, {})
})

// Planted: the terminal's Yes, which Claude does not always tell the hook of.
test('once Claude no longer waits for the person, the card goes', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.run('session.state', { status: 'waiting', waitingFor: 'permission' })
  await c.check()
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  await c.run('session.state', { status: 'busy' })
  assert.deepEqual(await r, {})
  assert.deepEqual(c.cards().map(e => e.state), ['open', 'gone'])
  c.decide('late', { approval: card.id, allow: false })
  await settled()
  assert.deepEqual(c.outcomes(), [['late', false, 'gone']])
  // Lem's own answer is not undone as Claude goes on with it.
  await c.run('session.state', { status: 'waiting', waitingFor: 'permission' })
  await c.check()
  const second = c.ask()
  await settled()
  c.decide('mine', { approval: c.cards().at(-1).id, allow: true })
  assert.deepEqual(await second.r, { decision: { behavior: 'allow' } })
  await c.run('session.state', { status: 'busy' })
  await settled()
  assert.deepEqual(c.cards().at(-1).state, 'allowed')
})

test('with no random source there are no cards, and the rest goes on', { timeout: 10000 }, async () => {
  const random = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true })
  let c
  try {
    c = await asking()
  } finally {
    Object.defineProperty(globalThis, 'crypto', random)
  }
  await c.check()
  assert.deepEqual(await c.ask().r, {})
  assert.deepEqual(c.cards(), [])
  assert.equal(c.holds, 0)
  c.do('m1', 'send', 'hello')
  await settled()
  assert.deepEqual(c.submitted.map(a => a.text), ['hello'])
})

for (const refused of ['tool.check', 'classic.PermissionRequest']) {
  test(`a Claude Code that refuses ${refused} gets no cards, and the rest goes on`, { timeout: 10000 }, async () => {
    const c = await asking({ refuse: [refused] })
    assert.equal(c.hooks[refused], undefined)
    if (c.hooks['tool.check']) await c.check()
    if (c.hooks['classic.PermissionRequest']) assert.deepEqual(await c.ask().r, {})
    assert.deepEqual(c.cards(), [])
    await c.run('tool.call', { tool: 'Bash', tool_use_id: 'toolu_9', input: { command: 'ls' } }, { text: 'ok' })
    assert.ok(c.events().some(e => e.kind === 'tool' && e.id === 'toolu_9'))
    c.do('m1', 'send', 'hello')
    await settled()
    assert.deepEqual(c.submitted.map(a => a.text), ['hello'])
  })
}

test('a conversation read again after the person answered there closes the card', { timeout: 10000 }, async () => {
  const c = await asking()
  await c.run('session.state', { status: 'waiting', waitingFor: 'permission' })
  await c.check()
  const { r } = c.ask()
  await settled()
  const [card] = c.cards()
  assert.equal(card.state, 'open')
  // Claude moved on and only its state, read at the next start, says so.
  c.state = { status: 'busy' }
  c.sent.length = 0
  c.hooks['session.load'](c.$, {}, async x => x)
  const late = new Promise(f => setTimeout(() => f('still open'), 500))
  assert.deepEqual(await Promise.race([r, late]), {})
  await settled()
  // The conversation sent again does not offer it.
  assert.ok(c.sent.some(m => m.t === 'begin'))
  assert.deepEqual(c.cards().filter(e => e.id === card.id && e.state === 'open'), [])
})

// set and command, as Claude Code 2.1.353 takes them from a plugin.
async function steered() {
  const c = await claude()
  steering(c)
  await c.start()
  await c.link()
  c.sent.length = 0
  c.act = (id, a, conv = 1) => c.hear({ t: 'do', conv, do: { id, ...a } })
  c.outcome = async id => {
    for (let i = 0; i < 100; i++) {
      const o = c.sent.find(m => m.t === 'outcome' && m.re === id)
      if (o) return o
      await settled()
    }
  }
  return c
}

test('a model is set only as one Claude itself lists now', async () => {
  const c = await steered()
  c.act('m1', { do: 'set', model: 'sonnet' })
  assert.deepEqual(await c.outcome('m1'), { t: 'outcome', re: 'm1', ok: true })
  assert.deepEqual(c.configSet, [{ key: 'model', value: 'sonnet' }])
  // The engine was told an older list: Claude's own now has no such model.
  c.act('m2', { do: 'set', model: 'fable' })
  assert.deepEqual(await c.outcome('m2'), { t: 'outcome', re: 'm2', ok: false, code: 'unsupported' })
  // Claude refuses it after all, or the call ends with no word.
  c.config = c.config.map(r => (r.key === 'model' ? { ...r, options: [...r.options, 'odd'] } : r))
  c.act('m3', { do: 'set', model: 'odd' })
  assert.deepEqual(await c.outcome('m3'), { t: 'outcome', re: 'm3', ok: true })
  c.setThrows = true
  c.act('m4', { do: 'set', model: 'opus' })
  assert.deepEqual(await c.outcome('m4'), { t: 'outcome', re: 'm4', ok: false, code: 'unknown' })
  // Of a conversation that is over.
  c.setThrows = false
  c.act('m5', { do: 'set', model: 'opus' }, 0)
  assert.deepEqual(await c.outcome('m5'), { t: 'outcome', re: 'm5', ok: false, code: 'gone' })
  assert.deepEqual(c.configSet.map(a => a.value), ['sonnet', 'odd', 'opus'])
})

// Planted: a mode, even one Claude's settings list, is never set; the settings' row is the default
// of new sessions and would loosen every later one. Nor is /plan or /sandbox run, which let Claude
// do more without asking.
test('no permission mode is set, nor /plan or /sandbox run', async () => {
  const c = await steered()
  for (const [id, mode] of [['p1', 'acceptEdits'], ['p2', 'default'], ['p3', 'plan'], ['p4', 'bypassPermissions']]) {
    c.act(id, { do: 'set', mode })
    assert.deepEqual(await c.outcome(id), { t: 'outcome', re: id, ok: false, code: 'unsupported' })
  }
  const refused = ['plan', '/plan', 'Plan', 'sandbox', '/sandbox', 'Sandbox']
  c.commands = [...c.commands, ...refused.map(name => ({ name, description: name, source: 'builtin' }))]
  for (const [i, name] of refused.entries()) {
    c.act('p' + (5 + i), { do: 'command', name })
    assert.deepEqual(await c.outcome('p' + (5 + i)), { t: 'outcome', re: 'p' + (5 + i), ok: false, code: 'unsupported' })
  }
  c.act('p11', { do: 'command', name: 'sandbox', args: 'auto' })
  assert.deepEqual(await c.outcome('p11'), { t: 'outcome', re: 'p11', ok: false, code: 'unsupported' })
  // Nor is any of them offered: the list looked at again is still the one told.
  c.sent.length = 0
  const looks = c.lists
  await c.run('turn.complete', { turnId: 't' })
  await settled()
  assert.ok(c.lists > looks)
  assert.deepEqual(c.events().filter(e => e.kind === 'commands'), [])
  assert.deepEqual(c.configSet, [])
  assert.deepEqual(c.ran, [])
})

test('a command runs only as one Claude lists, its words given as they are', async () => {
  const c = await steered()
  const words = 'a "b" $(id) `x`; c\n/clear'
  c.act('c1', { do: 'command', name: 'zz', args: words })
  assert.deepEqual(await c.outcome('c1'), { t: 'outcome', re: 'c1', ok: true })
  c.act('c2', { do: 'command', name: 'compact' })
  assert.deepEqual(await c.outcome('c2'), { t: 'outcome', re: 'c2', ok: true })
  assert.deepEqual(c.ran, [{ command: 'zz', args: words }, { command: 'compact' }])
  c.act('c3', { do: 'command', name: 'gone-now' })
  assert.deepEqual(await c.outcome('c3'), { t: 'outcome', re: 'c3', ok: false, code: 'unsupported' })
  c.runFails = true
  c.act('c4', { do: 'command', name: 'zz' })
  assert.deepEqual(await c.outcome('c4'), { t: 'outcome', re: 'c4', ok: false, code: 'failed' })
  c.act('c5', { do: 'command', name: 'zz' }, 7)
  assert.deepEqual(await c.outcome('c5'), { t: 'outcome', re: 'c5', ok: false, code: 'gone' })
  assert.equal(c.ran.length, 3)
})
