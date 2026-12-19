// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells Lem's engine, on this machine, what this session says and does. It only watches: every
// hook passes on what it was given, waits for nothing of Lem's, and a fault in here is kept
// from Claude (quiet). With Lem gone, switched off or not answering, nothing is sent.
//
// A plugin cannot open a socket, so the engine is reached through a program of Lem's that is
// started once, `lem agent-link`: one JSON object a line, both ways.

// By its full path: a project's settings may set PATH.
const HELPER = ['/bin/sh', '-c', 'exec "$HOME/.local/lib/lem/current/lem" agent-link']
const MAX_TEXT = 128 * 1024
const MAX_RESULT = 64 * 1024
const MAX_INPUT = 64 * 1024
// What may wait for the helper, which empties its input whatever the engine does.
const MAX_WAITING = 8 * 1024 * 1024
const MAX_SEND = 512 * 1024
const MAX_ROWS = 4096
const MAX_RECENT = 50
// What of a session is told at its start, in bytes: well under what may wait for the engine, here
// and in the helper, or a long session would be started over for ever.
const MAX_HISTORY = 4 * 1024 * 1024
const MAX_HISTORY_EVENTS = 4000
// The helper says little: what comes down without an end is none of its lines.
const MAX_LINE = 64 * 1024
const MIN_WAIT = 4000
const MAX_WAIT = 30000
const WAITING_FOR = { 'permission prompt': 'permission', 'input needed': 'input' }

let child = null
let opening = false
// Starts of the helper since one had a link, and how long the next is put off.
let tries = 0
let wait = MIN_WAIT

// The link the engine gave, 0 for none; and whether it has this session's history, so that
// what happens is sent as it happens.
let link = 0
let live = false
let run = 0

let waiting = []
let waitingSize = 0
let wake = null

// The session's last items, whole: what a link made in the middle of a turn finds missing in
// the history, which has a message only once it is complete.
const recent = new Map()
// Which tool call started a subagent, by the subagent's id.
const startedBy = new Map()
// What was typed last, as it was typed: a message that goes into a running turn is kept in the
// conversation only within words of Claude Code's own.
let typed = []
let state = { kind: 'state', status: 'idle' }

function quiet(f) {
  try {
    const r = f()
    if (r && typeof r.catch === 'function') r.catch(() => {})
  } catch {
    // Lem's view is then less than whole; the session is not touched.
  }
}

// --- to the engine ---

// The only thing a hook does of this: what a hook starts itself, an interrupt cancels.
function send(m) {
  if (!child) return
  const line = JSON.stringify(m) + '\n'
  waiting.push(line)
  waitingSize += bytes(line)
  if (waitingSize > MAX_WAITING) {
    // The session is told again from its start once there is room.
    drop()
    waiting.push(null)
  }
  if (wake) wake()
}

function drop() {
  live = false
  waiting = []
  waitingSize = 0
}

// One send at a time, of all that waits: Claude refuses a plugin that has many under way.
async function sender($, to) {
  while (child === to) {
    if (!waiting.length) {
      await new Promise(r => { wake = r })
      wake = null
      continue
    }
    if (waiting[0] === null) {
      waiting.shift()
      await $.clock.sleep(1000)
      quiet(() => begin($))
      continue
    }
    let text = ''
    while (waiting.length && waiting[0] !== null && (!text || text.length + waiting[0].length < MAX_SEND)) text += waiting.shift()
    waitingSize -= bytes(text)
    await $.process.send({ token: to.token, text })
  }
}

function emit(event) {
  if (live) send({ t: 'event', event })
}

async function helper($) {
  if (child || opening) return
  opening = true
  let code = 1
  const began = Date.now()
  try {
    const mine = await $.process.open({ argv: HELPER })
    child = mine
    quiet(() => sender($, mine))
    let rest = ''
    for (;;) {
      const p = await $.process.read({ token: mine.token })
      if (p.exit) {
        code = p.exit.code
        break
      }
      if (p.stream === 'stderr') continue
      const lines = (rest + p.text).split('\n')
      rest = lines.pop()
      if (rest.length > MAX_LINE) {
        code = 0
        await $.process.close({ token: mine.token })
        break
      }
      for (const l of lines) quiet(() => heard($, JSON.parse(l)))
    }
  } catch {
    // No such program, or it was closed.
  }
  child = null
  opening = false
  link = 0
  drop()
  if (wake) wake()
  // It ends by itself where there can be no link; otherwise it was killed, or is not there.
  if (code === 0 || ++tries >= 4) return
  if (Date.now() - began > 2 * MAX_WAIT) wait = MIN_WAIT
  $.clock.after(wait, () => quiet(() => helper($)))
  wait = Math.min(2 * wait, MAX_WAIT)
}

function heard($, m) {
  if (m.t === 'linked') {
    link = m.n
    tries = 0
    return begin($)
  }
  if (m.t === 'unlinked') {
    link = 0
    drop()
  }
}

// --- the session from its start ---

async function begin($) {
  if (!link) return
  const mine = ++run
  const before = state
  live = false
  const [id, version, cwd, model, info, read] = await Promise.all([
    $.session.id(), $.session.version(), $.session.cwd(), $.session.model(), $.session.info(), $.session.messages({ last: MAX_ROWS }),
  ])
  const rows = Array.isArray(read) ? read : []
  const history = []
  await addRows($, history, rows, undefined, 0)
  if (mine !== run || !link) return
  // What a hook heard while all this was read is newer.
  if (state === before) {
    if (info && info.state) state = stateOf(info.state)
    if (typeof model === 'string') state.model = model.slice(0, 80)
  }
  const said = new Set()
  for (const e of history) if (e.role === 'assistant') said.add((e.agent || '') + '\n' + e.text.trim())
  for (const { event, result } of recent.values()) {
    if (event.done && event.role === 'thinking') continue
    if (event.done && event.role === 'assistant' && said.has((event.agent || '') + '\n' + event.text.trim())) continue
    history.push(event)
    if (result) history.push(result)
  }
  const last = newest(history)
  send({ t: 'begin', n: link, session: { agent: 'claude-code', version: String(version.version).slice(0, 80), id: name(id), cwd }, cut: rows.length >= MAX_ROWS || last.length < history.length })
  live = true
  for (const e of last) emit(e)
  emit(state)
  if (live) send({ t: 'live' })
}

// newest is as much of the end of a history as is told.
function newest(history) {
  let size = 0
  let i = history.length
  while (i > 0 && history.length - i < MAX_HISTORY_EVENTS) {
    size += bytes(JSON.stringify(history[i - 1]))
    if (size > MAX_HISTORY) break
    i--
  }
  return history.slice(i)
}

// bytes is how long a text is in UTF-8, half a pair counted as more than it takes.
function bytes(text) {
  let n = text.length
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c > 0x7f) n += c > 0x7ff ? 2 : 1
  }
  return n
}

// addRows adds what a conversation's rows say, a subagent's behind the call that started it.
async function addRows($, out, rows, agent, depth) {
  for (const [i, row] of rows.entries()) {
    if (row.text && !(row.toolResults && row.toolResults.length) && !(row.role === 'user' && notTyped(row.text))) {
      out.push(message(row.uuid || `h${depth}.${out.length}.${i}`, row.role, row.text, true, agent))
    }
    for (const use of row.toolUses || []) {
      const answered = use.text !== undefined
      out.push(tool(use.tool_use_id, use.tool, use.input, answered ? 'done' : 'running', agent))
      if (use.agentId) {
        startedBy.set(use.agentId, use.tool_use_id)
        if (depth < 4) {
          const read = await $.session.messages({ agentId: use.agentId, last: MAX_ROWS })
          if (Array.isArray(read)) await addRows($, out, read, name(use.tool_use_id), depth + 1)
        }
      }
      if (answered) out.push(result(use.tool_use_id, use))
    }
  }
}

// What Claude Code itself puts in a conversation as the user's.
function notTyped(text) {
  return /^\s*(<(system-reminder|command-[a-z]+|local-command-[a-z]+|task-notification|bash-(stdout|stderr))>|\[Request interrupted by user)/.test(text)
}

// --- events ---

function name(id) {
  return String(id).replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 128) || '-'
}

function whose(agentId) {
  return agentId === undefined ? undefined : name(startedBy.get(agentId) || agentId)
}

// JSON leaves out a member that is undefined, and the engine refuses one it does not know.
function message(id, role, text, done, agent, source) {
  return { kind: 'message', id: name(id), role, text: text.slice(0, MAX_TEXT), done, agent, source, cut: text.length > MAX_TEXT || undefined }
}

function tool(id, toolName, input, st, agent) {
  const long = input !== undefined && JSON.stringify(input).length > MAX_INPUT
  return { kind: 'tool', id: name(id), name: String(toolName).slice(0, 80) || '-', input: long ? undefined : input, state: st, agent, cut: long || undefined }
}

function result(id, r) {
  const text = typeof r.deny === 'string' ? r.deny : typeof r.text === 'string' ? r.text : ''
  const { patch, long } = patchOf(r.result)
  return {
    kind: 'result', id: name(id), state: typeof r.deny === 'string' ? 'refused' : r.isError ? 'failed' : 'done',
    text: text.slice(0, MAX_RESULT), patch, cut: long || text.length > MAX_RESULT || undefined,
  }
}

function patchOf(r) {
  const from = r && r.structuredPatch
  // Any tool may answer with something of this name: one of another form is no patch.
  if (!Array.isArray(from) || !from.length || !from.every(isHunk)) return {}
  const patch = from.map(h => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: h.lines }))
  return JSON.stringify(patch).length > MAX_INPUT ? { long: true } : { patch }
}

function isHunk(h) {
  return h && [h.oldStart, h.oldLines, h.newStart, h.newLines].every(Number.isSafeInteger) && Array.isArray(h.lines) && h.lines.every(l => typeof l === 'string')
}

function stateOf(s) {
  return { kind: 'state', status: s.status, waiting_for: s.status === 'waiting' ? WAITING_FOR[s.waitingFor] || 'dialog' : undefined, model: state.model }
}

// item sends one that began or changed, whole, and keeps it.
function item(event) {
  const was = recent.get(event.id)
  event.at = was ? was.event.at : Date.now()
  recent.set(event.id, { event, result: was && was.result })
  if (recent.size > MAX_RECENT) {
    for (const [id, r] of recent) {
      if (r.event.done || r.result) {
        recent.delete(id)
        break
      }
    }
  }
  emit(event)
}

function settle(e) {
  const it = recent.get(e.id)
  if (it) it.result = e
  emit(e)
}

// chunk takes one piece of a response; open has the blocks not yet complete, by their place.
function chunk(e, c, open) {
  if (c.kind === 'text' || c.kind === 'thinking') {
    const was = open.get(c.index)
    if (!was) {
      close(open)
      const event = message(`${e.turnId}.${e.index}.${c.index}`, c.kind === 'text' ? 'assistant' : 'thinking', c.text, false, whose(e.agentId))
      open.set(c.index, event)
      item(event)
      return
    }
    was.text += c.text
    for (let i = 0; i < c.text.length; i += 16384) emit({ kind: 'delta', id: was.id, text: c.text.slice(i, i + 16384) })
  } else if (c.kind === 'tool') {
    close(open)
    item(tool(c.id, c.name, undefined, 'writing', whose(e.agentId)))
  } else if (c.kind === 'stop') {
    close(open)
  }
}

function close(open) {
  for (const was of open.values()) item(message(was.id, was.role, was.text, true, was.agent))
  open.clear()
}

// What a turn that was stopped left in the middle of.
function stopTools(agentId) {
  const agent = whose(agentId)
  for (const r of [...recent.values()]) {
    if (r.event.kind === 'tool' && !r.result && r.event.agent === agent) settle({ ...result(r.event.id, {}), state: 'stopped' })
  }
}

export function register(on) {
  on('session.start', ($, e, next) => {
    if (e.isInteractive && e.surface === 'terminal') $.clock.after(0, () => quiet(() => helper($)))
    return next(e)
  })

  // A conversation that was cleared, or left for another: the program goes on with the next.
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    quiet(() => {
      recent.clear()
      $.clock.after(0, () => quiet(() => begin($)))
    })
    return r
  })

  on('session.state', ($, e, next) => {
    quiet(() => {
      state = stateOf(e)
      emit(state)
    })
    return next(e)
  })

  on('prompt.submit', ($, e, next) => {
    quiet(() => {
      if (e.origin.kind === 'composer' && e.text.trim()) typed = [...typed.slice(-19), e.text.trim()]
    })
    return next(e)
  })

  on('session.append', async ($, e, next) => {
    const r = await next(e)
    quiet(() => {
      const m = e.message
      if (e.door !== 'prompt' && e.door !== 'delivery') return
      let text = m.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      if (m.type === 'attachment') text = m.name === 'queued_command' && e.origin.kind === 'composer' ? typed.find(t => text.includes(t)) : ''
      else if (m.type !== 'user' || m.isMeta || notTyped(text)) return
      typed = typed.filter(t => t !== text)
      if (text) item(message(e.uuid, 'user', text, true, whose(e.agentId), e.origin.kind === 'composer' ? 'terminal' : 'other'))
    })
    return r
  })

  // An agent that is woken again names no call, or another than the one that started it.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r && r.agentId && e.tool_use_id && !startedBy.has(r.agentId)) startedBy.set(r.agentId, e.tool_use_id)
    return r
  })

  on('turn.step', async function* ($, e, next) {
    const open = new Map()
    const it = next(e)
    let whole = false
    if (e.agentId === undefined) state = { ...state, model: e.model }
    try {
      for (;;) {
        const r = await it.next()
        if (r.done) {
          whole = true
          return r.value
        }
        quiet(() => chunk(e, r.value, open))
        yield r.value
      }
    } finally {
      quiet(() => close(open))
      if (!whole && it.return) await it.return()
    }
  })

  on('tool.call', async ($, e, next) => {
    // The last two are Claude Code's own and not the tool's.
    const { tool: toolName, tool_use_id: id, agentId, requestMeta, consent, ...input } = e
    quiet(() => item(tool(id, toolName, input, 'running', whose(agentId))))
    const r = await next(e)
    quiet(() => settle(result(id, r)))
    return r
  })

  on('turn.complete', ($, e, next) => {
    quiet(() => stopTools(e.agentId))
    return next(e)
  })
}
