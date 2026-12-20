// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells Lem's engine, on this machine, what this session says and does, and does here what the
// user asks for in Lem (act). Every hook only watches: it passes on what it was given, waits for
// nothing of Lem's, and a fault in here is kept from Claude (quiet). The one exception is a message
// of Lem's own that Claude would take in a later conversation than its own (taking). With Lem gone,
// switched off or not answering, nothing is sent.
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
const MAX_LINE = 1024 * 1024
// What stands in a conversation for a message that was not for it.
const LATE = '[A message from Lem was left out: it was for the conversation before this one]'
const CAN = ['send', 'queue', 'interrupt', 'attach', 'decide', 'set', 'command']
const MAX_QUEUED = 32
// A helper says it is alive every 10 s: one that is silent for five of these looks hangs.
const LOOK = 10000
const MAX_SILENT = 5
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
// Looks since the helper was last heard; null until it says it is alive, which an older one never
// does.
let silent = null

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

// Which conversation this is: what was asked for in one is not done in the next.
let conversation = 1
// The main conversation's running turn, null for none.
let turn = null
// The user's messages from Lem that Claude has not answered for yet, by the action that brought
// each: how it was sent, its text, whether it is in a conversation (taken), and whether its own ended before that
// (late). And which of them wait for the turn's end.
const mine = new Map()
const queued = new Set()
// The summaries Claude wrote of what it compacted, and whose summary is the next row.
const summaries = new Set()
let compacting = null
// What the turn about to start has of messages: late ones, and any other.
let coming = { late: false, other: false }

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

// watch closes a helper that hangs; helper then starts another. It counts looks and not time, or a
// computer that slept would find every helper silent.
async function watch($, to) {
  while (child === to) {
    await $.clock.sleep(LOOK)
    if (child === to && silent !== null && ++silent > MAX_SILENT) return $.process.close({ token: to.token })
  }
}

async function helper($) {
  if (child || opening) return
  opening = true
  let code = 1
  const began = Date.now()
  try {
    const it = await $.process.open({ argv: HELPER })
    child = it
    silent = null
    quiet(() => sender($, it))
    quiet(() => watch($, it))
    let rest = ''
    for (;;) {
      const p = await $.process.read({ token: it.token })
      if (p.exit) {
        code = p.exit.code
        break
      }
      if (silent !== null) silent = 0
      if (p.stream === 'stderr') continue
      const lines = (rest + p.text).split('\n')
      rest = lines.pop()
      if (rest.length > MAX_LINE) {
        code = 0
        await $.process.close({ token: it.token })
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
  quiet(unbind)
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
    quiet(unbind)
    tries = 0
    return begin($)
  }
  if (m.t === 'unlinked') {
    link = 0
    quiet(unbind)
    drop()
  }
  if (m.t === 'alive') silent = 0
  if (m.t === 'do') return act($, m)
}

// --- what the user asks for in Lem ---

// act does one thing, once, and says how it ended: ok only when Claude has taken it. Nothing here
// is tried again.
async function act($, { conv, do: a }) {
  const code = conv !== conversation ? 'gone' : a.do === 'interrupt' ? await interrupt($) : a.do === 'decide' ? await decide(a)
    : a.do === 'set' ? await setModel($, a) : a.do === 'command' ? await command($, a) : await submit($, a)
  if (code !== null) send({ t: 'outcome', re: a.id, ok: code === undefined, code })
}

async function interrupt($) {
  const was = turn
  // A turn that began before this was loaded is not known, and cannot be stopped from here.
  if (was === null) return state.status === 'idle' ? 'gone' : 'failed'
  try {
    await $.turn.abort({ turnId: was })
  } catch {
    // It had ended, or it goes on.
    return turn === was ? 'failed' : 'gone'
  }
}

// setModel changes the session's model as /model does: Claude Code saves it as the default for new
// sessions too, which no plugin can avoid. A permission mode is not taken: the only way a plugin has
// to the running session's mode is /plan, and planning may let auto mode's classifier approve shell
// commands that would otherwise be put to the person.
async function setModel($, a) {
  // Claude's own list, now, and not what the engine was told: the name may no longer be in it.
  const rows = await soft(() => $.config.list())
  if (!Array.isArray(rows) || !choicesOf(rows, 'model').some(c => c.name === a.model)) return 'unsupported'
  let r
  try {
    r = await $.config.set({ key: 'model', value: a.model })
  } catch {
    return 'unknown'
  }
  quiet(() => has($))
  return r && typeof r.deny === 'string' ? 'failed' : undefined
}

// Commands that change what Claude may do without asking, which Lem does not change (setModel),
// however Claude writes their names: /plan turns on plan mode, and /sandbox's auto-allow, set with
// no dialog by "/sandbox auto", lets shell commands run unasked. The engine refuses the same list,
// and a test of its own holds the two equal.
const askingCommands = ['plan', 'sandbox']
const changesAsking = name => askingCommands.includes(name.replace(/^\//, '').toLowerCase())

// command runs one of the session's slash commands as if the person typed it, its arguments given
// as they are: Claude Code hands them to the command, and nothing here types them or gives them to
// a shell. A command does with them what it does when typed. It waits, as a typed one does, for
// the turn that runs.
async function command($, { name: called, args }) {
  if (typeof called !== 'string' || changesAsking(called) || (args !== undefined && typeof args !== 'string')) return 'unsupported'
  const list = await soft(() => $.command.list())
  if (!Array.isArray(list) || !list.some(c => c && c.name === called)) return 'unsupported'
  try {
    await $.command.run(args ? { command: called, args } : { command: called })
  } catch {
    // Claude Code refused it: unknown by now, or it takes none from a plugin at this moment.
    return 'failed'
  }
  quiet(() => has($))
}

// The engine leaves out a text that is empty: files alone are a message.
async function submit($, { do: how, id, text = '', files }) {
  text = attached(text, files)
  // Claude Code refuses it from a plugin: it would be a command.
  if (/^\s*\//.test(text)) return 'unsupported'
  if (mine.size >= MAX_QUEUED) return 'busy'
  const m = { how, text, taken: false, late: false }
  mine.set(id, m)
  let code
  try {
    const taken = $.prompt.submit(how === 'queue' ? { text, asUser: true } : { text, asUser: true, wait: false })
    if (how === 'queue') {
      queued.add(id)
      tellQueue()
    }
    const r = await taken
    // Claude Code's words for a session that was stopped with Esc, before this came or while it
    // waited.
    if (typeof r.drop === 'string') code = /session was stopped|removed from the queue/.test(r.drop) ? 'stopped' : 'failed'
  } catch {
    code = 'unknown'
  }
  mine.delete(id)
  if (queued.delete(id)) tellQueue()
  // Told when its conversation ended.
  return m.late ? null : code
}

// attached is a message with the files that came with it: their absolute paths after its words,
// each one word as a shell reads it and a space between, as a terminal types a file dropped on
// it. A plugin's prompt carries no pictures and Claude Code expands no @ mention in it, so Claude
// reads each file itself. A prompt that begins with / would run as a command: a path that would
// begin one is quoted. Lem's engine let through only paths it checked, none with a line break or
// a control in it. The Agent view reads these paths back off the end to show them as files.
function attached(text, files) {
  if (!Array.isArray(files) || !files.length) return text
  const list = files.map(shellWord)
  if (!text.trim()) return list.map((p, i) => (i === 0 && p.startsWith('/') ? `'${p}'` : p)).join(' ')
  return `${text.trimEnd()} ${list.join(' ')}`
}

// A path as one word to a shell, as the terminal of the Lem page quotes one it types: as it is
// when nothing in it is special, else in single quotes, with a quote, a backslash and a ! each
// outside them behind a backslash.
function shellWord(p) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/['\\!]/g, c => `'\\${c}'`)}'`
}

// leave gives up what still waits as a conversation ends. Claude keeps it and would take it in the
// next, where its words are then left out (taking): so it is told now, while the page still shows
// the conversation it was for.
function leave() {
  for (const [id, m] of mine) {
    if (m.taken || m.late) continue
    m.late = true
    queued.delete(id)
    send({ t: 'outcome', re: id, ok: false, code: 'gone' })
  }
  tellQueue()
}

// taking finds which of the user's messages from Lem a row is, the one that came first of two that
// are the same. Claude takes them in order, but a running turn passes over those that wait for its
// end. There its words are among Claude Code's own, and the longest is it: the words of one message
// may be in another. A row whose words another plugin changed is the first that can be it.
function taking(m) {
  const words = textOf(m)
  const waits = [...mine.values()].filter(x => !x.taken && (m.type !== 'attachment' || x.how === 'send'))
  const x = (m.type === 'attachment' ? waits.filter(x => words.includes(x.text)).sort((a, b) => b.text.length - a.text.length)[0]
    : waits.find(x => x.text === words)) || waits[0]
  if (x) x.taken = true
  return x
}

function tellQueue() {
  const queue = [...queued].map(id => ({ id, text: mine.get(id).text.slice(0, 1000) }))
  state = { ...state, queue: queue.length ? queue : undefined }
  emit(state)
}

// --- the session from its start ---

async function begin($) {
  if (!link) return
  const my = ++run
  const conv = conversation
  const before = state
  live = false
  const [id, version, cwd, model, info, read] = await Promise.all([
    $.session.id(), $.session.version(), $.session.cwd(), $.session.model(), $.session.info(), $.session.messages({ last: MAX_ROWS }),
  ])
  const rows = Array.isArray(read) ? read : []
  const history = []
  await addRows($, history, rows, undefined, 0)
  if (my !== run || !link) return
  // What a hook heard while all this was read is newer.
  if (state === before) {
    if (info && info.state) {
      const was = state.status
      state = stateOf(info.state)
      // Moved on while this was read: the person answered there.
      if (was === 'waiting' && state.status !== 'waiting') quiet(answeredThere)
    }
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
  send({ t: 'begin', n: link, session: { agent: 'claude-code', version: String(version.version).slice(0, 80), id: name(id), cwd }, conv, can: CAN, cut: rows.length >= MAX_ROWS || last.length < history.length })
  live = true
  for (const e of last) emit(e)
  emit(state)
  if (live) send({ t: 'live' })
  quiet(() => hasAfresh($))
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
      out.push(message(row.uuid || `h${depth}.${out.length}.${i}`, summaries.has(row.uuid) ? 'summary' : row.role, row.text, true, agent))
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
  return text.startsWith(LATE) || /^\s*(<(system-reminder|command-[a-z]+|local-command-[a-z]+|task-notification|bash-(stdout|stderr))>|\[Request interrupted by user)/.test(text)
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
  return { kind: 'state', status: s.status, waiting_for: s.status === 'waiting' ? WAITING_FOR[s.waitingFor] || 'dialog' : undefined, model: state.model, mode: state.mode, context: state.context, queue: state.queue }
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

function textOf(m) {
  return m.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
}

// A compaction appends its mark, then Claude's own summary as if the user had written it.
function compaction(e, m) {
  if (m.type === 'system') {
    if (m.name === 'compact_boundary') compacting = { agent: e.agentId }
    return
  }
  if (m.type !== 'user' || !compacting || compacting.agent !== e.agentId) return
  compacting = null
  summaries.add(e.uuid)
  item(message(e.uuid, 'summary', textOf(m), true, whose(e.agentId)))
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

// --- what the session has: its commands, the models and modes it takes, its context ---

// What the engine takes of each (wire.MaxAgentCommands and the like): a list past them would end
// the link, so less is sent.
const MAX_COMMANDS = 1000
const MAX_CHOICES = 64
const MAX_NAME = 256
const MAX_ABOUT = 300
// A line is at most 1 MiB, and the list of commands is one line.
const MAX_COMMANDS_SIZE = 512 * 1024
// Nothing says when a command is added or Claude's lists change: they are looked at this often,
// and sent only when they did.
const LOOK_HAS = 15000

// The lists as last sent on this link, so that only a change is sent.
let told = { commands: null, choices: null }
let looking = 0

// soft is what f resolves to, or undefined where it cannot be read: an older Claude has none of
// it.
function soft(f) {
  try {
    return Promise.resolve(f()).catch(() => undefined)
  } catch {
    return Promise.resolve(undefined)
  }
}

// hasAfresh sends all of it again on a new link or conversation, and looks at it from then on.
function hasAfresh($) {
  told = { commands: null, choices: null }
  const me = ++looking
  quiet(async () => {
    await has($)
    while (me === looking && link) {
      await $.clock.sleep(LOOK_HAS)
      if (me === looking && live) await has($)
    }
  })
}

// has looks at what the session has, one look at a time: one asked for during a look is made
// once after it, so no older reading is sent after a newer one.
let looked = null
let again = false
function has($) {
  if (looked) {
    again = true
    return looked
  }
  looked = (async () => {
    try {
      do {
        again = false
        await look($)
      } while (again)
    } finally {
      looked = null
    }
  })()
  return looked
}

// look reads what the session has now and sends what changed.
async function look($) {
  if (!live) return
  const [commands, rows, mode, usage, model] = await Promise.all([
    soft(() => $.command.list()), soft(() => $.config.list()), soft(() => $.state.get({ plugin: 'engine', key: 'mode' })),
    soft(() => $.session.usage()), soft(() => $.session.model()),
  ])
  if (!live) return
  if (Array.isArray(commands)) tell('commands', { kind: 'commands', commands: commandsOf(commands) })
  // The settings' permission mode is the default of new sessions, not this one's: no mode is
  // offered (setModel).
  if (Array.isArray(rows)) tell('choices', { kind: 'choices', models: choicesOf(rows, 'model'), modes: [] })
  const now = { ...state }
  if (mode && typeof mode.value === 'string') now.mode = named(mode.value)
  if (typeof model === 'string') now.model = model.slice(0, 80)
  if (usage) now.context = contextOf(usage)
  if (now.mode !== state.mode || now.model !== state.model || JSON.stringify(now.context) !== JSON.stringify(state.context)) {
    state = now
    emit(state)
  }
}

function tell(kind, event) {
  const text = JSON.stringify(event)
  if (told[kind] === text) return
  told[kind] = text
  emit(event)
}

// named is a name of Claude's as the engine takes one: never cut, as a part of it would be
// another name.
function named(s) {
  return typeof s === 'string' && s && bytes(s) <= MAX_NAME ? s : undefined
}

function commandsOf(list) {
  const out = []
  let size = 0
  for (const c of list) {
    const name = named(c && c.name)
    // Not offered, as no mode is (setModel).
    if (!name || changesAsking(name) || out.length >= MAX_COMMANDS) continue
    const description = typeof c.description === 'string' ? c.description.slice(0, MAX_ABOUT) : ''
    // As it goes on the line: escaping can make it longer than its characters.
    size += bytes(JSON.stringify({ name, description })) + 1
    if (size > MAX_COMMANDS_SIZE) break
    out.push({ name, description })
  }
  return out
}

// choicesOf is what a row of Claude's settings takes. Claude gives each value by its name alone,
// which is then its label too.
function choicesOf(rows, key) {
  const row = rows.find(r => r && r.key === key)
  const options = row && Array.isArray(row.options) ? row.options : []
  return options.map(named).filter(Boolean).slice(0, MAX_CHOICES).map(name => ({ name, label: name }))
}

// contextOf is the window's fill, unknown before the conversation's first answer.
function contextOf(usage) {
  const c = usage.context
  if (!c || !Number.isSafeInteger(c.tokens) || c.tokens < 0 || !Number.isSafeInteger(c.window) || c.window <= 0) return undefined
  return { used: c.tokens, max: c.window }
}

// --- what Claude asks the person: approvals and questions ---
//
// Claude opens its own dialog in the terminal and, beside it, asks the PermissionRequest hooks;
// whichever answers first counts, and the other is let go: a person at the terminal goes on as
// if Lem were not there. A card is offered only there, so only for what Claude puts to a person:
// what it allows or refuses by itself, or leaves to auto mode's classifier, makes none. Each card
// is the link's that made it, and goes with it.

const QUESTION = 'AskUserQuestion'
const PLAN = 'ExitPlanMode'
// Claude lets a hook go once it has spent its own budget (40 s on the builds seen, as little as
// 10 s on others), and a process's wait is not counted in it. The dialog in the terminal stays
// either way.
const HOLD = ['/bin/cat']
// How long a card waits for Lem at most. A request with no dialog in the terminal, as one of a
// subagent in the background, cannot be told from the event: past this it is left to Claude.
const MAX_HOLD = 10 * 60 * 1000
const MAX_FIELD = 4096
const MAX_DEPTH = 32
const MAX_QUESTIONS = 16
const MAX_OPTIONS = 32
const MAX_ASKING = 64
const REFUSED = 'The user refused this.'

// What Claude's own check put to a person, by the call: a PermissionRequest names none.
const asking = new Map()
// The cards offered and not yet answered, by their own id.
const cards = new Map()
let made = 0
// Of this loading of the mod alone: an id another Claude, or this one before a reload, gave a card
// never names one of these. Without a random source there are no cards.
const TOKEN = (() => {
  try {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(8))
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
})()

function callKey(toolName, input) {
  return toolName + '\n' + JSON.stringify(input)
}

function noteAsk(e, d) {
  if (!d || d.decision !== 'ask' || e.approver !== 'person' || typeof e.tool_use_id !== 'string') return
  const key = callKey(e.tool, e.input)
  // The newest is the one asked next.
  asking.delete(key)
  asking.set(key, { id: e.tool_use_id, reason: typeof d.reason === 'string' ? d.reason : '' })
  if (asking.size > MAX_ASKING) asking.delete(asking.keys().next().value)
}

// asked forgets a call once it has run or been refused.
function asked(id) {
  for (const [key, a] of asking) if (a.id === id) asking.delete(key)
}

// offer makes the card for what Claude is about to ask in the terminal, or null where there is
// none to make: no link, a call its check did not put to a person, or one of no known form.
function offer(e) {
  if (!link || !live || !TOKEN) return null
  const key = callKey(e.tool_name, e.tool_input)
  const call = asking.get(key)
  if (!call) return null
  asking.delete(key)
  const id = `ask-${TOKEN}-${++made}`
  const event = e.tool_name === QUESTION ? questionCard(id, call, e.tool_input) : approvalCard(id, call, e.tool_name, e.tool_input)
  if (!event) return null
  const card = { id, link, call: call.id, input: e.tool_input, event, done: false, settled: false }
  // Answered once: by the first of Lem, the terminal and the link's end.
  card.answer = new Promise(r => { card.settle = v => !card.settled && ((card.settled = true), r(v), true) })
  cards.set(id, card)
  item(event)
  return card
}

function questionCard(id, call, input) {
  const from = input && Array.isArray(input.questions) ? input.questions : []
  if (!from.length || from.length > MAX_QUESTIONS) return null
  const seen = new Set()
  const questions = []
  for (const q of from) {
    const options = q && Array.isArray(q.options) ? q.options : []
    if (!q || !field(q.question) || seen.has(q.question) || (q.header !== undefined && !field(q.header, true)) || !options.length ||
      options.length > MAX_OPTIONS || !options.every(o => o && field(o.label) && (o.description === undefined || field(o.description, true)))) return null
    seen.add(q.question)
    questions.push({ question: q.question, header: q.header || '', multi: q.multiSelect === true, options: options.map(o => ({ label: o.label, description: o.description || '' })) })
  }
  return { kind: 'question', id, tool: name(call.id), state: 'open', questions }
}

function field(s, empty) {
  return typeof s === 'string' && (empty || s !== '') && bytes(s) <= MAX_FIELD
}

// An approval is offered with Allow only when all of it is shown: its whole call, the plan in it
// included. A plan too long for that is still shown, to its bound, with Deny alone.
function approvalCard(id, call, toolName, input) {
  if (typeof toolName !== 'string' || !toolName || bytes(toolName) > 256) return null
  const text = JSON.stringify(input)
  const whole = text !== undefined && bytes(text) <= MAX_INPUT && depthOf(input) <= MAX_DEPTH
  const plan = toolName === PLAN && input && typeof input.plan === 'string' ? input.plan : undefined
  // A plan to approve that is not there to be read is left to the terminal.
  if (toolName === PLAN && plan === undefined) return null
  const planWhole = plan === undefined || bytes(plan) <= MAX_TEXT
  const cut = !whole || !planWhole
  return {
    kind: 'approval', id, tool: name(call.id), name: toolName, input: whole ? input : undefined, reason: call.reason.slice(0, MAX_FIELD),
    state: 'open', plan: planWhole ? plan : undefined, choices: cut ? ['deny'] : ['allow', 'deny'], cut: cut || undefined,
  }
}

// How deep a value nests its arrays and objects, counted no further than past the bound.
function depthOf(v, d = 0) {
  if (d > MAX_DEPTH || v === null || typeof v !== 'object') return d
  let most = d + 1
  for (const x of Object.values(v)) most = Math.max(most, depthOf(x, d + 1))
  return most
}

// held waits for the card's answer while the terminal's dialog is open, and is what the hook
// returns: Lem's answer, or none once the terminal answered, the link went, or Claude let the hook
// go.
async function held($, card, signal) {
  let hold = null
  try {
    if (signal) {
      if (signal.aborted) card.settle(null)
      signal.addEventListener('abort', () => card.settle(null))
    }
    try {
      hold = await $.process.open({ argv: HOLD })
      $.process.read({ token: hold.token }).catch(() => {})
    } catch {
      // The hook then has its own budget, and the terminal's dialog the rest.
    }
    $.clock.after(MAX_HOLD, () => card.settle(null))
    const answer = await card.answer
    // Claude takes no answer from a hook it has let go.
    const taken = answer !== null && !(signal && signal.aborted)
    if (answer) answer.taken(taken)
    closeCard(card, taken ? answer.shown : { state: 'gone' })
    return taken ? answer.decision : null
  } catch {
    closeCard(card, { state: 'gone' })
    return null
  } finally {
    if (hold) $.process.close({ token: hold.token }).catch(() => {})
  }
}

function closeCard(card, how) {
  if (card.done) return
  card.done = true
  cards.delete(card.id)
  item({ ...card.event, ...how })
  // Its call's result says the rest; a link made later is not offered it.
  recent.delete(card.id)
}

// answeredThere lets go of every open card once Claude no longer waits for the person: the
// terminal's dialog was answered, and Claude does not always let the hook go when it is.
function answeredThere() {
  // One that Lem answered is closed as Claude takes that answer.
  for (const card of [...cards.values()]) if (card.settle(null)) closeCard(card, { state: 'gone' })
}

// ran lets go of the cards of a call that ran, or was refused: past this none is asked.
function ran(id) {
  for (const card of [...cards.values()]) {
    if (card.call !== id) continue
    card.settle(null)
    closeCard(card, { state: 'gone' })
  }
}

// unbind lets go of the cards of a link that is no more: none of them can be answered from Lem,
// and the terminal's dialogs go on.
function unbind() {
  for (const card of [...cards.values()]) {
    if (card.link === link) continue
    card.settle(null)
    closeCard(card, { state: 'gone' })
  }
}

// decide gives a card the owner's answer, once, and says whether Claude took it.
async function decide(a) {
  const kind = a.approval !== undefined ? 'approval' : 'question'
  const card = cards.get(kind === 'approval' ? a.approval : a.question)
  if (!card || card.settled || card.link !== link || card.event.kind !== kind) return 'gone'
  let decision, shown
  if (kind === 'approval') {
    if ((a.allow && (a.comment !== undefined || !card.event.choices.includes('allow'))) || (!a.allow && !card.event.choices.includes('deny'))) return 'unsupported'
    // A plan is approved by giving it back to Claude.
    decision = a.allow ? { behavior: 'allow', ...(card.event.name === PLAN ? { updatedInput: card.input } : {}) } : { behavior: 'deny', message: a.comment || REFUSED }
    shown = { state: a.allow ? 'allowed' : 'denied', by: 'lem' }
  } else {
    const answers = answersOf(card.event.questions, a.answers)
    if (!answers) return 'invalid'
    decision = { behavior: 'allow', updatedInput: { ...card.input, answers } }
    shown = { state: 'answered', by: 'lem', answers: a.answers }
  }
  const taken = await new Promise(r => card.settle({ decision: { decision }, shown, taken: r }) || r(false))
  return taken ? undefined : 'gone'
}

// Claude's form of the answers: one text a question, those of a question of many joined.
function answersOf(questions, given) {
  if (!given || typeof given !== 'object' || Object.keys(given).length !== questions.length) return null
  const out = {}
  for (const q of questions) {
    const a = given[q.question]
    if (!Array.isArray(a) || !a.length || (!q.multi && a.length > 1) || !a.every(s => typeof s === 'string' && s.trim())) return null
    out[q.question] = a.join(', ')
  }
  return out
}

export function register(on) {
  // A Claude Code without one of these two refuses it, and there are then no cards: the rest of
  // the mod goes on.
  try {
    on('tool.check', async ($, e, next) => {
      const d = await next(e)
      quiet(() => noteAsk(e, d))
      return d
    })
  } catch {
    // Nothing is noted, so nothing is offered.
  }

  // Beside Claude's own dialog, never in its place: the terminal's answer ends this.
  try {
    on('classic.PermissionRequest', async ($, e, next) => {
      const r = await next(e)
      if (r && r.decision) return r
      let card = null
      quiet(() => { card = offer(e) })
      if (!card) return r
      return (await held($, card, next.signal)) || r
    })
  } catch {
    // Asked in the terminal alone.
  }

  on('session.start', ($, e, next) => {
    if (e.isInteractive && e.surface === 'terminal') $.clock.after(0, () => quiet(() => helper($)))
    return next(e)
  })

  // A conversation that was cleared, or left for another: the program goes on with the next.
  on('session.load', async ($, e, next) => {
    conversation++
    quiet(leave)
    const r = await next(e)
    quiet(() => {
      recent.clear()
      summaries.clear()
      $.clock.after(0, () => quiet(() => begin($)))
    })
    return r
  })

  on('session.state', ($, e, next) => {
    quiet(() => {
      const was = state.status
      state = stateOf(e)
      emit(state)
      if (was === 'waiting' && state.status !== 'waiting') quiet(answeredThere)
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
    let source, sent
    quiet(() => {
      if (e.door !== 'prompt' && e.door !== 'delivery') return
      source = e.origin.kind === 'composer' ? 'terminal' : e.origin.kind === 'plugin' && e.origin.name === 'lem-agent' ? 'lem' : 'other'
      if (e.agentId !== undefined) return
      if (source === 'lem') sent = taking(e.message)
      if (e.door === 'prompt') coming[sent && sent.late ? 'late' : 'other'] = true
    })
    if (sent && sent.late) return next({ ...e, message: { ...e.message, content: [{ type: 'text', text: LATE }] } })
    const r = await next(e)
    quiet(() => {
      const m = e.message
      if (e.door === 'compaction') return compaction(e, m)
      if (e.door !== 'prompt' && e.door !== 'delivery') return
      let text = textOf(m)
      if (m.type === 'attachment') {
        const words = text
        if (m.name !== 'queued_command') text = ''
        else if (source === 'terminal') text = typed.filter(t => words.includes(t)).sort((a, b) => b.length - a.length)[0]
        else text = sent ? sent.text : ''
      } else if (m.type !== 'user' || m.isMeta || notTyped(text)) return
      if (source === 'terminal') typed = typed.filter(t => t !== text)
      if (text) item(message(e.uuid, 'user', text, true, whose(e.agentId), source))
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
    quiet(() => ran(id))
    quiet(() => settle(result(id, r)))
    quiet(() => asked(id))
    return r
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    turn = e.turnId
    const { late, other } = coming
    coming = { late: false, other: false }
    const r = await next(e)
    if (late && !other) {
      // There is nothing to answer. With something else in the turn, that is answered.
      try {
        await $.turn.abort({ turnId: e.turnId })
      } catch {
        // It is answered, without the words.
      }
    }
    return r
  })

  on('turn.complete', ($, e, next) => {
    if (e.turnId === turn) turn = null
    quiet(() => stopTools(e.agentId))
    if (e.agentId === undefined) quiet(() => has($))
    return next(e)
  })

  // A Claude Code that does not know one of these refuses it; the rest of the mod goes on, and
  // the look every 15 s sees the change.
  // The permission mode changed: by Shift+Tab, a command, a plan's end. Its name must be written
  // here as it is: Claude lists what a mod reads of its own.
  // Each is called as a statement of its own: Claude reads the module and refuses an on() whose
  // value is passed on.
  try {
    on('state.set', { plugin: 'engine', key: 'mode' }, ($, e, next) => {
      quiet(() => $.clock.after(0, () => quiet(() => has($))))
      return next(e)
    })
  } catch {
    // Seen at the next look.
  }

  // A model chosen with /model or in /config; a command may also add commands or change a list.
  try {
    on('config.set', async ($, e, next) => {
      const r = await next(e)
      quiet(() => has($))
      return r
    })
  } catch {
    // Seen at the next look.
  }

  try {
    on('command.run', async ($, e, next) => {
      const r = await next(e)
      quiet(() => has($))
      return r
    })
  } catch {
    // Seen at the next look.
  }
}
