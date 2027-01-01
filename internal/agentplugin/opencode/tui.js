// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells Lem's engine, on this machine, what the session shown in this terminal says and does, and
// does there what the user asks for in Lem. OpenCode loads it into its terminal program.
//
// One OpenCode server serves every terminal, and each terminal's plugin is told of every session's
// events and could answer any of them. This one speaks for one conversation alone: the session its
// own terminal shows, with the sessions that one started (heard). What is asked for in Lem is done
// to that session, and an answer goes to a card this plugin made of it, or nowhere.

import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DRAWN, MAX_HISTORY_EVENTS, approval, attached, bytes, choice, drawn, field, hunks, isObject, itemID, message, named, openLink, plain, quiet, result, tool,
} from './link.js'

const MIN_VERSION = [2, 6, 7]
// Every function of OpenCode's that is used here: with one of them gone nothing is started.
const NEEDS = [
  'data.listen', 'data.session.get', 'data.session.sync', 'data.session.status', 'data.session.family',
  'data.session.message.list', 'data.session.message.sync', 'data.session.pending.list', 'data.session.pending.sync',
  'data.session.permission.list', 'data.session.permission.sync', 'data.session.form.list', 'data.session.form.sync',
  'data.location.default', 'data.location.command.list', 'data.location.command.sync', 'data.location.skill.list', 'data.location.skill.sync',
  'data.location.agent.list', 'data.location.model.list', 'data.location.provider.list', ...['agent', 'model', 'provider', 'config'].flatMap(kind => [`data.location.${kind}.sync`, `data.location.${kind}.invalidate`]),
  'client.plugin.list', 'client.message.list', 'client.permission.reply', 'client.session.prompt', 'client.session.interrupt',
  'client.session.command', 'client.session.switchAgent', 'client.session.switchModel', 'client.session.message.get',
  'client.session.form.reply', 'client.session.inbox.update',
  'ui.router.current', 'ui.model.current', 'ui.slot', 'keymap.dispatch', 'keymap.mode.current',
]

const HOME = 'home'
// How often the terminal is asked what it shows: nothing says when that changes.
const LOOK = 200
// How long a session that could not be read is left before it is asked for again.
const AGAIN = 2000
// `opencode --auto` answers a request itself, some 50 ms after it is made: no card is shown for it.
const HOLD = 250
const PAGE = 100
const MAX_CHILDREN = 20
const MAX_DEEP = 4
// What waits while a session not met before is asked for.
const MAX_UNKNOWN = 2000
const MAX_COMMANDS = 1000
const MAX_COMMANDS_SIZE = 512 * 1024
const MAX_ABOUT = 300
const MAX_CHOICES = 64
const MAX_QUESTIONS = 16
const MAX_OPTIONS = 32
const MAX_QUEUED = 32
const SOON = 500
// A first message may have a worktree made for it before its session is there.
const MAX_FIRST = 120000
// The outcome comes when the message's turn does.
const LATER = Symbol('later')

// The agents that OpenCode has for its modes, by what each is called in the page. The person's settings
// or the repository's may give either other rules: it is offered all the same, as in the terminal. An
// agent by any other id is shown, and chosen in the terminal alone.
const MODES = { Build: 'build', Plan: 'plan' }

// modeName is an agent's id as the page shows it: quoted unless it is plain lower-case
// ASCII, which cannot be taken for one of the two.
function modeName(id) {
  const name = Object.keys(MODES).find(k => MODES[k] === id)
  return name ?? (/^[a-z][a-z0-9_.\/-]*$/.test(id) ? id : `“${id}”`)
}

// OpenCode's tools in the page's words: the name, and what the members each acts on are called there.
const TOOLS = {
  shell: ['Bash', { command: 'command', description: 'description' }],
  edit: ['Edit', { path: 'file_path', oldString: 'old_string', newString: 'new_string' }],
  write: ['Write', { path: 'file_path', content: 'content' }],
  read: ['Read', { path: 'file_path' }],
  glob: ['Glob', { pattern: 'pattern' }],
  grep: ['Grep', { pattern: 'pattern' }],
  webfetch: ['WebFetch', { url: 'url' }],
  websearch: ['WebSearch', { query: 'query' }],
  subagent: ['Agent', { description: 'description', prompt: 'prompt' }],
}
// What a tool asks leave for where that is not the tool's own name.
const ACTIONS = { write: 'edit', patch: 'edit' }
// Whether a call's input says that a resource is what it touches.
const sameFile = (r, { path }, directory) => typeof path === 'string' && resolve(directory, r) === resolve(directory, path)
const SAYS = {
  shell: (r, { command }) => typeof command === 'string' && command.includes(r),
  read: sameFile,
  glob: (r, { pattern }) => r === pattern, grep: (r, { pattern }) => r === pattern,
  webfetch: (r, { url }) => r === url, websearch: (r, { query }) => r === query, subagent: (r, { agent }) => r === agent,
}

export function translate(name, input) {
  // Which files a patch changed is known once it has: see endEvents.
  if (name === 'patch') {
    const decoy = isObject(input) && Object.keys(input).some(k => DRAWN.Edit.includes(k))
    return { name: 'Edit', input: decoy ? { 'as the agent gave it': input } : input }
  }
  if (!Object.hasOwn(TOOLS, name)) return { name: plain(name), input }
  const [to, words] = TOOLS[name]
  return drawn({ name, to, words, input })
}

// asked is what a request asks for as its card shows it. The call is drawn as itself only where it
// says all that the request does: a call may have been changed since, or be asked about for something
// else, and what the request says is what is allowed.
export function asked(request, call, directory) {
  const { action, resources, metadata } = request
  const input = call && call.input
  const all = { name: plain(action), input: { action, resources, metadata, tool: call && call.name, input } }
  if (!isObject(input) || (ACTIONS[call.name] ?? call.name) !== action) return all
  if (action === 'edit') return changed(request, call, directory) ?? all
  if (!Object.hasOwn(SAYS, call.name) || ['resources', 'metadata'].some(k => Object.hasOwn(input, k))) return all
  const t = translate(call.name, input)
  if (t.name !== TOOLS[call.name][0] || !resources.every(r => SAYS[call.name](r, input, directory))) return all
  const whole = resources.length === 1 && (call.name !== 'shell' || resources[0] === input.command.trim())
  const said = Object.entries(metadata ?? {}).every(([k, v]) => v === undefined || JSON.stringify(v) === JSON.stringify(input[k]))
  return { name: t.name, input: { ...t.input, ...(!whole && { resources }), ...(!said && { metadata }) } }
}

// changed is a change to files as OpenCode worked it out, null where the request has none: what is
// written may be other than what the agent gave.
function changed({ resources, metadata }, { name, input }, directory) {
  const files = metadata && metadata.files
  if (!Array.isArray(files) || !files.length || !files.every(f => typeof f.file === 'string' && typeof f.patch === 'string')) return null
  const lines = f => f.patch.split('\n')
  if (name === 'patch') {
    // OpenCode's diff of a patch is without the indent that all its lines have, and has a moved file
    // under its new name alone.
    const moved = resources.filter(r => !files.some(f => f.file === r))
    return {
      name: 'Patch',
      input: { resources, changes: files.map(f => ({ file: f.file, status: f.status, diff: lines(f) })), ...(moved.length && { 'removed by a move': moved }), 'as the agent gave it': input },
    }
  }
  const { name: to, input: { content, old_string, new_string, ...rest } } = translate(name, input)
  const one = files.length === 1 && resources.length === 1 && files[0].file === resources[0] && sameFile(resources[0], input, directory)
  if (!one || to !== TOOLS[name][0] || Object.hasOwn(rest, 'diff')) return null
  return { name: to, input: { ...rest, diff: lines(files[0]) } }
}

// within is whether an earlier piece of a patch has all that piece i did. OpenCode gives each as a change
// up to the file as the whole patch left it, so the first that does not delete the file has the rest. Of
// a file that is gone in the end, deleted or moved, each has its own part alone.
function within(files, i, directory) {
  const { file } = files[i]
  if (!files.slice(0, i).some(f => f.file === file && f.status !== 'deleted')) return false
  // A piece has the file's new name, and in its diff the path it was read from. Another file's lines are
  // in no other piece.
  const from = f => /^--- (.*)/m.exec(f.patch)?.[1]
  const path = resolve(directory, file)
  if (from(files[i]) !== path) return false
  const last = files.findLast(f => f.file === file || from(f) === path)
  return last.file === file && last.status !== 'deleted'
}

// questions is a form as a question card has it, null for one that only the terminal can show.
export function questions(form) {
  if (!form || !form.metadata || form.metadata.kind !== 'question' || !Array.isArray(form.fields)) return null
  if (!form.fields.length || form.fields.length > MAX_QUESTIONS) return null
  const out = []
  const seen = new Set()
  for (const f of form.fields) {
    const known = ['key', 'type', 'title', 'description', 'options', 'custom', 'required', 'placeholder']
    if (!Object.keys(f).every(k => known.includes(k)) || (f.type !== 'string' && f.type !== 'multiselect')) return null
    const question = f.description || f.title
    const header = (f.description && f.title) || ''
    const options = f.options
    if (!field(question) || seen.has(question) || !field(header, true) || !Array.isArray(options) || !options.length || options.length > MAX_OPTIONS) return null
    if (!options.every(o => choice(o.label) && field(o.description ?? '', true)) || new Set(options.map(o => o.label)).size !== options.length) return null
    seen.add(question)
    out.push({
      question, header, multi: f.type === 'multiselect', only: f.custom === true ? undefined : true,
      options: options.map(o => ({ label: o.label, description: o.description ?? '' })),
    })
  }
  return out
}

// answersOf is the form's answer in OpenCode's words, null for one that does not answer it.
export function answersOf(form, asks, given) {
  if (!given || typeof given !== 'object' || Object.keys(given).length !== asks.length) return null
  const out = []
  for (const [i, q] of asks.entries()) {
    const f = form.fields[i]
    const said = Object.hasOwn(given, q.question) ? given[q.question] : undefined
    if (!Array.isArray(said) || !said.length || (!q.multi && said.length > 1)) return null
    const values = said.map(s => {
      const o = f.options.find(o => o.label === s)
      return o ? o.value : q.only ? undefined : s
    })
    if (!values.every(v => typeof v === 'string')) return null
    out.push([f.key, q.multi ? values : values[0]])
  }
  return Object.fromEntries(out)
}

function atLeast(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version))
  if (!m) return false
  for (const [i, min] of MIN_VERSION.entries()) if (+m[i + 1] !== min) return +m[i + 1] > min
  return true
}

function has(context) {
  return NEEDS.every(path => typeof path.split('.').reduce((v, k) => v?.[k], context) === 'function')
}

export default {
  id: 'lem-agent',
  setup(context) {
    try {
      if (atLeast(context.app.version) && has(context)) return adapter(context)
    } catch {
      // OpenCode goes on as if Lem were not there.
    }
  },
}

function adapter(context) {
  const { data, ui } = context
  // The files of a message are read by the server, which --server puts on another machine.
  const remote = process.argv.some(a => a === '--server' || a.startsWith('--server='))

  // The conversation shown: its number, and its session, HOME before the first message made one.
  let conv = 0
  let root = null
  let at = null
  // One telling from the start: what is still under way for an older one is let go.
  let run = 0
  // The first message given to the home screen, until its session is there.
  let typed = null
  // That message once it is in the session, which OpenCode does not mark as Lem's.
  let firstSent = null
  // What OpenCode tells of its field for a message.
  let prompt = null
  // The folder of which it is known what its home screen chooses from.
  let known = null
  let learning = false

  // Of what was told since then.
  let open = new Map() // texts still being written, by their item
  let running = new Map() // calls still running, by their item: the tool, and the session
  let startedBy = new Map() // the call that started a subagent, by its session
  let pending = new Map() // the user's messages not yet taken into the conversation
  let requests = new Map() // approvals asked for, by OpenCode's id
  let forms = new Map()
  let status = { busy: false }
  let said = ''
  let lists = { commands: '', choices: '' }
  // Lem's queued messages whose turn has not come, by the action that brought each.
  const queued = new Set()
  // Events of sessions not known yet, in order.
  const unknown = new Map()

  const link = openLink({ begin: () => begin(), act: m => act(m) })

  // --- whose an event is ---

  // rootOf is the session at the top of the one named, undefined where one between is not known.
  // OpenCode's own answer takes an unknown session for one with nothing above it.
  function rootOf(id) {
    for (let i = 0; i < 32; i++) {
      const info = data.session.get(id)
      if (!info) return undefined
      if (!info.parentID) return id
      id = info.parentID
    }
    return null
  }

  async function findRoot(id) {
    for (let i = 0; i < 32; i++) {
      if (!data.session.get(id)) await data.session.sync(id)
      const info = data.session.get(id)
      if (!info) return null
      if (!info.parentID) return id
      id = info.parentID
    }
    return null
  }

  // sessionOf is whose an event is, undefined for one of no session.
  function sessionOf(e) {
    const d = e.data
    return d && (typeof d.sessionID === 'string' ? d.sessionID : d.form && d.form.sessionID)
  }

  // heard passes on what happens in the conversation shown, and nothing else. An event of a session
  // not known yet waits until that is asked for, once, and then counts as any other.
  function heard(e) {
    if (e.type === 'server.connected') {
      known = null
      // The home screen has nothing that a lost connection could have changed.
      return root === HOME && link.live() ? tell() : begin()
    }
    if (/^(agent|command|skill|model|provider)\.updated$/.test(e.type)) return later()
    const id = sessionOf(e)
    if (id === undefined || !link.live() || root === null || root === HOME) return
    if (id === 'global') return global(e)
    const waits = unknown.get(id)
    if (waits) {
      if (waits.length < MAX_UNKNOWN) waits.push(e)
      return
    }
    const top = rootOf(id)
    if (top === root) return take(e, id)
    if (top !== undefined) return
    const now = run
    const list = [e]
    unknown.set(id, list)
    return findRoot(id).catch(() => null).then(top => {
      if (unknown.get(id) === list) unknown.delete(id)
      if (now === run && link.live() && top === root) for (const e of list) quiet(() => take(e, id))
    })
  }

  // A form of no session is shown in every terminal of its folder, and answered in one.
  function global(e) {
    if (e.type === 'form.created') {
      if (e.location && e.location.directory === at.directory) forms.set(e.data.form.id, { card: null })
    } else if (e.type === 'form.replied' || e.type === 'form.cancelled') forms.delete(e.data.id)
    tell()
  }

  // --- what the terminal shows ---

  // look follows the terminal to another session. A page of another plugin's keeps the last one.
  async function look() {
    const route = ui.router.current()
    if (typed) return firstEnds(route)
    const shown = route.type === 'session' ? route.sessionID : route.type === 'home' || root === null ? HOME : null
    if (root === HOME && shown === HOME && context.location && link.linked()) {
      if (!settled()) return learn()
      if (at === null || at.directory !== context.location.directory) return begin()
    }
    if (shown === null || shown === look.at) return
    look.at = shown
    if (shown !== HOME && root !== null && rootOf(shown) === root) return
    // OpenCode keeps what waits in the session that was left, and takes it there.
    for (const action of queued) settle(action)
    leave()
    root = null
    conv++
    const now = run
    const top = shown === HOME ? HOME : await findRoot(shown).catch(() => null)
    if (now !== run) return
    if (top === null) {
      lookAgain(shown)
      return
    }
    root = top
    return begin()
  }

  function lookAgain(shown) {
    const now = run
    setTimeout(() => {
      if (now !== run) return
      root = null
      look.at = undefined
    }, AGAIN).unref()
  }

  // leave forgets all that belongs to the telling before: no answer reaches it any more, and nothing
  // is added to it. What happens until the next is read from OpenCode's own store by then.
  function leave() {
    run++
    link.still()
    for (const r of requests.values()) clearTimeout(r.timer)
    open = new Map()
    running = new Map()
    startedBy = new Map()
    pending = new Map()
    requests = new Map()
    forms = new Map()
    unknown.clear()
    said = ''
    lists = { commands: '', choices: '' }
  }

  // --- a session from its start ---

  const session = (id, cwd) => ({ agent: 'opencode', version: String(context.app.version).slice(0, 80), id: itemID(id), cwd })

  const settled = () => context.location !== undefined && context.location.directory === known

  // learn has OpenCode's terminal know what its home screen chooses from. In a folder that is new to it
  // the server has no plugins at first, not even its own, and the providers and agents are theirs: until
  // then the terminal falls back to a model that nobody chose.
  async function learn() {
    if (learning) return
    learning = true
    try {
      const where = context.location
      const { data: plugins } = await context.client.plugin.list({ location: { directory: where.directory } })
      if (!plugins.length) return
      await Promise.all(['agent', 'model', 'provider', 'config'].map(kind => {
        data.location[kind].invalidate(where)
        return data.location[kind].sync(where)
      }))
      known = where.directory
    } finally {
      learning = false
    }
  }

  async function begin() {
    if (!link.linked() || root === null) return
    leave()
    const now = run
    const id = root
    if (id === HOME) {
      at = null
      if (!settled()) return
      at = context.location
      status = { busy: false, model: chosen() }
      link.tell({ session: session(HOME, at.directory), conv, can: ['send'], cut: false, history: [], state: stateNow() })
      return
    }
    const wanted = [
      data.session.sync(id), data.session.message.sync(id), data.session.pending.sync(id),
      ...[...new Set([id, ...data.session.family(id)])].flatMap(s => [data.session.permission.sync(s), data.session.form.sync(s)]),
    ]
    await Promise.allSettled(wanted)
    const read = { rows: new Map(), cut: false }
    await readRows(read, id, 0)
    const info = data.session.get(id)
    if (now !== run || !link.linked()) return
    if (!info) return lookAgain(id)

    // From here on nothing waits: what OpenCode holds is read at one moment, and every event after
    // it is taken as it comes.
    at = info.location
    status = {
      busy: data.session.status(id) === 'running', model: info.model && modelName(info.model.providerID, info.model.id), mode: info.agent,
    }
    status.used = data.session.message.list(id).findLast(m => m.type === 'assistant' && m.tokens)?.tokens
    for (const p of data.session.pending.list(id)) if (p.type === 'user') pending.set(p.id, p)
    const waiting = new Set([...pending.values()].map(p => lemAction(p.payload.metadata)))
    for (const action of queued) if (!waiting.has(action)) settle(action, 'unknown')
    const history = []
    addRows(history, read, id, undefined)
    const can = ['send', 'queue', 'interrupt', 'decide', 'set', 'command']
    if (!remote) can.push('attach')
    said = JSON.stringify(stateNow())
    link.tell({ session: session(id, at.directory), conv, can, cut: read.cut, title: info.title, history, state: stateNow() })
    for (const s of new Set([id, ...data.session.family(id)])) {
      for (const r of data.session.permission.list(s) ?? []) askedFor(r)
      for (const f of data.session.form.list(s) ?? []) formed(f)
    }
    for (const f of data.session.form.list('global', at) ?? []) forms.set(f.id, { card: null })
    tell()
    return offers()
  }

  // readRows fetches what OpenCode's terminal does not hold of a conversation: it keeps the newest
  // few messages, and a subagent's only once that is opened.
  async function readRows(read, id, depth) {
    const rows = []
    let cursor
    do {
      const page = await context.client.message.list(cursor ? { sessionID: id, limit: PAGE, cursor } : { sessionID: id, limit: PAGE, order: 'desc' }).catch(() => null)
      if (!page) {
        // One the terminal has only just made is not on the server yet: what it holds is all there is.
        read.cut = rows.length > 0
        break
      }
      rows.push(...page.data)
      cursor = page.cursor && page.cursor.next
    } while (cursor && rows.length < MAX_HISTORY_EVENTS && depth === 0)
    if (cursor) read.cut = true
    read.rows.set(id, rows.reverse())
    if (depth === MAX_DEEP) return
    const children = []
    for (const row of rowsNow(read, id)) for (const p of row.content ?? []) if (p.type === 'tool' && childOf(p)) children.push(childOf(p))
    if (children.length > MAX_CHILDREN) read.cut = true
    for (const child of new Set(children.slice(-MAX_CHILDREN))) {
      if (read.rows.has(child)) continue
      await Promise.allSettled([data.session.sync(child), data.session.message.sync(child)])
      if (rootOf(child) === root) await readRows(read, child, depth + 1)
    }
  }

  // rowsNow is a conversation as it is at this moment: the newest from what OpenCode keeps up to
  // date, what is older as it was fetched.
  function rowsNow(read, id) {
    const held = data.session.message.list(id)
    const ids = new Set(held.map(m => m.id))
    const fetched = read.rows.get(id) ?? []
    const from = fetched.findIndex(m => ids.has(m.id))
    return [...(from < 0 ? fetched : fetched.slice(0, from)), ...held]
  }

  function addRows(out, read, id, agent) {
    const rows = rowsNow(read, id)
    const revert = data.session.get(id)?.revert
    const end = revert ? rows.findIndex(m => m.id === revert.messageID) : -1
    for (const row of end < 0 ? rows : rows.slice(0, end)) {
      const created = row.time && row.time.created
      if (row.type === 'user') {
        if (!pending.has(row.id)) out.push(userMessage(row.id, row, created, agent))
      } else if (row.type === 'skill') out.push(message({ id: row.id, role: 'user', text: '@' + row.name, done: true, at: created, agent }))
      else if (row.type === 'compaction') {
        if (row.status === 'failed') out.push(failed(row.id, row.error, created, agent))
        else if (row.summary) out.push(message({ id: row.id, role: 'summary', text: row.summary, done: true, at: created, agent }))
      } else if (row.type === 'shell') addShell(out, row, agent)
      else if (row.type === 'assistant') addAnswer(out, read, row, agent, id)
    }
  }

  function addAnswer(out, read, row, agent, id) {
    const at = row.time.created
    const over = row.time.completed !== undefined
    const count = { text: 0, reasoning: 0 }
    for (const [i, part] of row.content.entries()) {
      if (part.type === 'tool') {
        const item = callID(row.id, part.id)
        const input = part.state.status === 'streaming' ? undefined : part.state.input
        const child = childOf(part)
        if (child) startedBy.set(child, item)
        const ended = part.state.status === 'completed' || part.state.status === 'error'
        out.push(toolEvent(item, part.name, input, ended || part.state.status === 'running' ? 'running' : 'writing', part.time.created, agent))
        if (child && read.rows.has(child) && !read.told?.has(child)) {
          read.told = (read.told ?? new Set()).add(child)
          addRows(out, read, child, item)
        }
        if (part.state.status === 'completed') out.push(...endEvents(item, part.name, part.state, folderOf(id), part.time.created, agent))
        else if (part.state.status === 'error') out.push(resultEvent(item, failure(part.state.error), part.state))
        else running.set(item, { name: part.name, session: id })
      } else if (part.type === 'text' || part.type === 'reasoning') {
        const event = message({
          id: textID(row.id, part.type, count[part.type]++), role: part.type === 'text' ? 'assistant' : 'thinking',
          text: part.text, done: over || i < row.content.length - 1, at, agent,
        })
        if (!event.done) open.set(event.id, { event, text: part.text, session: id, told: part.text !== '' })
        if (event.text) out.push(event)
      }
    }
    if (row.error && row.error.type !== 'aborted') out.push(failed(row.id, row.error, at, agent))
  }

  function addShell(out, row, agent) {
    const id = `shell.${row.shellID}`
    out.push(tool({ id, name: 'Bash', input: { command: row.command }, state: 'running', at: row.time.created, agent }))
    if (row.status !== 'running') out.push(shellResult(id, row, row.output))
  }

  // --- items ---

  const textID = (messageID, kind, ordinal) => itemID(`${messageID}.${kind === 'text' ? 't' : 'r'}${ordinal}`)
  // A model's own id of a call may come again in a later answer.
  const callID = (messageID, id) => itemID(`${messageID}:${id}`)
  const childOf = part => (part.name === 'subagent' && part.state.metadata && typeof part.state.metadata.sessionID === 'string' ? part.state.metadata.sessionID : undefined)
  const folderOf = id => (data.session.get(id)?.location ?? at).directory
  const agentOf = id => (id === root ? undefined : startedBy.get(id) ?? itemID(id))

  // A message that Lem sent carries the action that brought it, by which the page knows it.
  const lemAction = metadata => metadata && typeof metadata.lem === 'string' && metadata.lem !== '' ? metadata.lem : undefined

  function userMessage(id, { text = '', files, metadata }, at, agent) {
    const names = (files ?? []).map(f => f.name).filter(n => n && !text.includes(n)).map(n => `[${n}]`)
    return message({
      id, role: 'user', text: [text, ...names].filter(Boolean).join('\n'), done: true, at, agent,
      source: agent !== undefined ? 'other' : id === firstSent || lemAction(metadata) ? 'lem' : 'terminal',
    })
  }

  const failed = (id, error, at, agent) => message({ id: `${id}.error`, role: 'assistant', text: String(error.message), done: true, at, agent })

  function toolEvent(id, name, input, state, at, agent) {
    const t = translate(name, input)
    return tool({ id, name: t.name, input: t.input, state, at, agent })
  }

  function failure(error) {
    const type = error && error.type
    return type === 'permission.rejected' ? 'refused' : type === 'aborted' ? 'stopped' : 'failed'
  }

  function resultEvent(id, state, { content, metadata, error }) {
    const files = metadata && metadata.files
    const text = (content ?? []).map(c => (c.type === 'text' ? c.text : `[${c.name ?? c.type}]`))
    if (error) text.unshift(String(error.message))
    return result({ id, state, text: text.join('\n'), patch: Array.isArray(files) && files.length === 1 ? hunks(files[0].patch) : undefined })
  }

  // What a call that worked comes to. The page has one file to an edit, and a patch may change many:
  // each is an edit of its own, the first of them the call itself.
  function endEvents(id, name, state, directory, at, agent) {
    const files = state.metadata && state.metadata.files
    if (name !== 'patch' || !Array.isArray(files) || !files.length || !files.every(f => typeof f.file === 'string')) return [resultEvent(id, 'done', state)]
    return files.filter((_, i) => !within(files, i, directory)).flatMap((f, i) => {
      // In front, where an id that is too long is not cut.
      const own = i === 0 ? id : `${i}.${id}`
      return [tool({ id: own, name: 'Edit', input: { file_path: f.file }, state: 'running', at, agent }), resultEvent(own, 'done', { metadata: { files: [f] } })]
    })
  }

  function shellResult(id, shell, output) {
    return result({ id, state: shell.status === 'exited' && !shell.exit ? 'done' : 'failed', text: (output && output.output) || '' })
  }

  // --- what happens ---

  function take(e, id) {
    const d = e.data
    const agent = agentOf(id)
    const main = id === root
    switch (e.type) {
      case 'session.renamed':
        if (main) link.title(d.title)
        return
      case 'session.agent.selected':
        if (main) status.mode = d.agent
        return tell()
      case 'session.model.selected':
        if (main) status.model = modelName(d.model.providerID, d.model.id)
        return tell()
      case 'session.revert.staged':
      case 'session.revert.cleared':
      case 'session.revert.committed':
        return begin()
      case 'session.inbox.enqueued':
        if (d.item.type !== 'user') return
        pending.set(d.inboxID, { id: d.inboxID, type: 'user', ...d.item, session: id })
        return tell()
      case 'session.inbox.delivery.changed':
        if (pending.has(d.inboxID)) pending.get(d.inboxID).delivery = d.delivery
        return tell()
      case 'session.inbox.cancelled':
        settle(lemAction(pending.get(d.inboxID)?.payload.metadata), 'stopped')
        pending.delete(d.inboxID)
        return tell()
      case 'session.inbox.delivered': {
        const p = pending.get(d.inboxID)
        if (!p) return
        pending.delete(d.inboxID)
        link.emit(userMessage(p.id, p.payload, e.created, agent))
        settle(lemAction(p.payload.metadata))
        return tell()
      }
      case 'session.execution.started':
        if (main) status.busy = true
        return tell()
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        closeAll(id)
        if (e.type === 'session.execution.interrupted') stopCalls(id)
        if (main) status.busy = false
        return tell()
      case 'session.step.started':
        if (!main) return
        // One chosen as the step began is the session's by now, and the step's is not.
        status.mode = data.session.get(id)?.agent ?? d.agent
        status.model = modelName(d.model.providerID, d.model.id)
        return tell()
      case 'session.step.ended':
        closeAll(id)
        if (main) status.used = d.tokens
        return tell()
      case 'session.step.failed':
        closeAll(id)
        if (d.error.type !== 'aborted') link.emit(failed(d.assistantMessageID, d.error, e.created, agent))
        return
      case 'session.text.started':
      case 'session.reasoning.started':
        return begins(d, e, id, agent)
      case 'session.text.delta':
      case 'session.reasoning.delta':
        return grows(d, e)
      case 'session.text.ended':
      case 'session.reasoning.ended':
        begins(d, e, id, agent)
        return ends(textID(d.assistantMessageID, kindOf(e), d.ordinal), d.text)
      case 'session.tool.input.started': {
        const item = callID(d.assistantMessageID, d.id)
        running.set(item, { name: d.name, session: id })
        return link.emit(toolEvent(item, d.name, undefined, 'writing', e.created, agent))
      }
      case 'session.tool.called': {
        const item = callID(d.assistantMessageID, d.id)
        const { name } = running.get(item) ?? {}
        if (name) link.emit(toolEvent(item, name, d.input, 'running', e.created, agent))
        return
      }
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const item = callID(d.assistantMessageID, d.id)
        const child = d.metadata && d.metadata.sessionID
        if (typeof child === 'string' && running.get(item)?.name === 'subagent') startedBy.set(child, item)
        if (e.type === 'session.tool.progress') return
        const { name } = running.get(item) ?? {}
        running.delete(item)
        if (e.type === 'session.tool.failed') return link.emit(resultEvent(item, failure(d.error), d))
        for (const event of endEvents(item, name, d, folderOf(id), e.created, agent)) link.emit(event)
        return
      }
      case 'session.shell.started': {
        const item = `shell.${d.shell.id}`
        return link.emit(tool({ id: item, name: 'Bash', input: { command: d.shell.command }, state: 'running', at: e.created, agent }))
      }
      case 'session.shell.ended':
        return link.emit(shellResult(`shell.${d.shell.id}`, d.shell, d.output))
      case 'session.compaction.ended':
        return link.emit(message({ id: `compaction.${e.id}`, role: 'summary', text: d.text, done: true, at: e.created, agent }))
      case 'session.compaction.failed':
        return link.emit(failed(e.id, d.error, e.created, agent))
      case 'permission.asked':
        return askedFor(d)
      case 'permission.replied':
        return replied(d)
      case 'form.created':
        return formed(d.form)
      case 'form.replied':
        return formEnded(d.id, d.answer)
      case 'form.cancelled':
        return formEnded(d.id)
    }
  }

  const kindOf = e => (e.type.startsWith('session.text.') ? 'text' : 'reasoning')

  // The call an event is about, as OpenCode holds it. A model may give two calls of one answer the same
  // id: which is meant is then not known.
  function callIn(id, messageID, call) {
    const row = data.session.message.list(id).find(m => m.id === messageID)
    return row && partOf(row, call)
  }

  function partOf(row, call) {
    const parts = (row.content ?? []).filter(p => p.type === 'tool' && p.id === call)
    return parts.length === 1 ? parts[0] : undefined
  }

  function begins(d, e, id, agent) {
    const item = textID(d.assistantMessageID, kindOf(e), d.ordinal)
    if (open.has(item)) return
    const event = message({ id: item, role: kindOf(e) === 'text' ? 'assistant' : 'thinking', text: '', done: false, at: e.created, agent })
    open.set(item, { event, text: '', session: id, told: false })
  }

  function grows(d, e) {
    const id = textID(d.assistantMessageID, kindOf(e), d.ordinal)
    const o = open.get(id)
    if (!o) return
    o.text += d.delta
    if (!o.told) {
      o.told = true
      link.emit({ ...o.event, text: '' })
    }
    for (let i = 0; i < d.delta.length; i += 16384) link.emit({ kind: 'delta', id, text: d.delta.slice(i, i + 16384) })
  }

  function ends(id, text) {
    const { event } = open.get(id)
    open.delete(id)
    if (text) link.emit(message({ ...event, text, done: true }))
  }

  function closeAll(session) {
    for (const [id, o] of [...open]) if (o.session === session) ends(id, o.text)
  }

  // What a turn that was stopped left in the middle of.
  function stopCalls(session) {
    for (const [id, call] of [...running]) {
      if (call.session !== session) continue
      running.delete(id)
      link.emit(result({ id, state: 'stopped', text: '' }))
    }
  }

  // --- state ---

  const modelName = (providerID, id) => named(`${providerID}/${id}`)

  function chosen() {
    const m = ui.model.current()
    return m && modelName(m.providerID, m.modelID)
  }

  function stateNow() {
    const open = [...requests.values()].some(r => r.card)
    const asks = [...forms.values()]
    const waiting = open ? 'permission' : asks.some(f => f.card) ? 'input' : asks.length || [...requests.values()].some(r => r.dialog) ? 'dialog' : undefined
    const queue = [...pending.values()].filter(p => p.delivery === 'queue' && (p.session ?? root) === root).slice(0, MAX_QUEUED)
      .map(p => ({ id: itemID(lemAction(p.payload.metadata) ?? p.id), text: (p.payload.text ?? '').slice(0, 1000) }))
    return {
      kind: 'state', status: waiting ? 'waiting' : status.busy ? 'busy' : 'idle', waiting_for: waiting, model: status.model,
      mode: status.mode && named(modeName(status.mode)), context: usage(), queue: queue.length ? queue : undefined,
    }
  }

  function usage() {
    const t = status.used
    const model = status.model && (data.location.model.list(at) ?? []).find(m => modelName(m.providerID, m.id) === status.model)
    const max = model && model.limit && model.limit.context
    const used = t && t.input + t.output + t.reasoning + t.cache.read + t.cache.write
    return Number.isSafeInteger(used) && Number.isSafeInteger(max) && max > 0 ? { used, max } : undefined
  }

  function tell() {
    if (!link.live()) return
    const state = stateNow()
    const text = JSON.stringify(state)
    if (text === said) return
    said = text
    link.emit(state)
  }

  // --- approvals and questions ---

  // askedFor makes a card of a request, once it has stood for a moment. What it shows is looked up
  // by the request's own word of the call it came from, in the session that asks.
  function askedFor(r) {
    if (requests.has(r.id)) return
    const now = run
    const request = { session: r.sessionID, card: null, dialog: false }
    requests.set(r.id, request)
    const call = callOf(r).catch(() => undefined)
    request.timer = setTimeout(() => quiet(async () => {
      const found = await call
      if (now !== run || requests.get(r.id) !== request) return
      const { name, input } = asked(r, found, folderOf(r.sessionID))
      if (named(name)) {
        const why = [r.message, r.metadata && r.metadata.reason].filter(s => typeof s === 'string').join('\n')
        request.card = approval({
          id: r.id, tool: r.source ? callID(r.source.messageID, r.source.id) : r.id, name, input, reason: why, at: Date.now(), known: found !== undefined && isObject(found.input),
        })
        link.emit(request.card)
      } else request.dialog = true
      tell()
    }), HOLD)
    request.timer.unref()
  }

  async function callOf(r) {
    if (!r.source || r.source.type !== 'tool') return undefined
    let part = callIn(r.sessionID, r.source.messageID, r.source.id)
    if (!part || part.state.status === 'streaming') {
      const row = await context.client.session.message.get({ sessionID: r.sessionID, messageID: r.source.messageID })
      part = partOf(row, r.source.id)
    }
    return part && part.state.status !== 'streaming' ? { name: part.name, input: part.state.input } : undefined
  }

  function replied({ requestID, reply }) {
    const request = requests.get(requestID)
    if (!request) return
    clearTimeout(request.timer)
    requests.delete(requestID)
    if (request.card) link.emit({ ...request.card, state: reply === 'reject' ? 'denied' : 'allowed', by: request.lem ? 'lem' : 'terminal' })
    tell()
  }

  function formed(form) {
    if (forms.has(form.id)) return
    const asks = questions(form)
    const call = form.metadata && form.metadata.tool
    const card = asks && { kind: 'question', id: itemID(form.id), at: Date.now(), tool: call ? callID(call.messageID, call.id) : itemID(form.id), state: 'open', questions: asks }
    forms.set(form.id, { form, card, session: form.sessionID })
    if (card) link.emit(card)
    tell()
  }

  function formEnded(id, answer) {
    const f = forms.get(id)
    if (!f) return
    forms.delete(id)
    if (f.card) link.emit(answer === undefined ? { ...f.card, state: 'gone' } : { ...f.card, state: 'answered', by: f.lem ? 'lem' : 'terminal', answers: shownAnswers(f, answer) })
    tell()
  }

  // The answers in the card's words, none where the terminal left a question open or gave one the
  // card does not have.
  function shownAnswers({ form, card }, answer) {
    const out = card.questions.map((q, i) => {
      const f = form.fields[i]
      const given = answer[f.key] === undefined ? [] : [answer[f.key]].flat()
      return [q.question, given.map(v => f.options.find(o => o.value === v)?.label ?? (q.only ? undefined : v))]
    })
    return out.every(([, a]) => a.length && a.every(s => field(s))) ? Object.fromEntries(out) : undefined
  }

  // --- what the session has ---

  let soon = null
  function later() {
    if (soon) return
    soon = setTimeout(() => {
      soon = null
      quiet(offers)
    }, SOON)
    soon.unref()
  }

  async function offers() {
    if (!link.live() || root === HOME) return
    const now = run
    const here = data.location
    await Promise.allSettled([here.command.sync(at), here.skill.sync(at), here.agent.sync(at), here.model.sync(at), here.provider.sync(at)])
    if (now !== run || !link.live()) return
    offer('commands', { kind: 'commands', commands: commandsNow() })
    offer('choices', { kind: 'choices', models: modelsNow().slice(0, MAX_CHOICES).map(({ name, label }) => ({ name, label })), modes: modesNow().map(name => ({ name, label: name })) })
    tell()
  }

  function offer(kind, event) {
    const text = JSON.stringify(event)
    if (lists[kind] === text) return
    lists[kind] = text
    link.emit(event)
  }

  function commandsNow() {
    const out = []
    const seen = new Set()
    let size = 0
    const skills = (data.location.skill.list(at) ?? []).map(s => ({ name: s.id, description: s.description }))
    for (const c of [...(data.location.command.list(at) ?? []), ...skills]) {
      if (!named(c.name) || seen.has(c.name) || out.length >= MAX_COMMANDS) continue
      seen.add(c.name)
      const command = { name: c.name, description: (c.description ?? '').slice(0, MAX_ABOUT) }
      size += bytes(JSON.stringify(command)) + 1
      if (size > MAX_COMMANDS_SIZE) break
      out.push(command)
    }
    return out
  }

  // The models of the providers that are connected, the one in use first where the list is long.
  function modelsNow() {
    const connected = new Set((data.location.provider.list(at) ?? []).map(p => p.id))
    const all = (data.location.model.list(at) ?? []).filter(m => connected.has(m.providerID) && m.enabled !== false && m.status !== 'deprecated')
      .map(m => ({ name: modelName(m.providerID, m.id), label: named(m.name) ?? named(m.id), model: { providerID: m.providerID, id: m.id } }))
      .filter(m => m.name && m.label)
    const used = all.findIndex(m => m.name === status.model)
    return used < MAX_CHOICES ? all : [all[used], ...all.slice(0, used), ...all.slice(used + 1)]
  }

  // Those that OpenCode's own terminal lets be chosen: either can be turned off or hidden.
  function modesNow() {
    const agents = (data.location.agent.list(at) ?? []).filter(a => a.mode !== 'subagent' && !a.hidden).map(a => a.id)
    return Object.keys(MODES).filter(name => agents.includes(MODES[name]))
  }

  // --- what the user asks for in Lem ---

  // settle says how a queued message ended, which is once its turn came.
  function settle(action, code) {
    if (queued.delete(action)) link.outcome(action, code)
  }

  // act does one thing, once, and says how it ended. What was asked of a conversation that is not
  // shown any more is not done.
  async function act({ conv: of, do: a }) {
    let code = 'gone'
    if (of === conv) {
      try {
        code = root === HOME ? first(a) : await doing(a, root)
      } catch (e) {
        code = refusal(e)
      }
    }
    if (code !== LATER) link.outcome(a.id, code)
  }

  // OpenCode's own refusals have a name of their own; anything else is a request that may have
  // reached it or not.
  function refusal(e) {
    const kind = String((e && e._tag) || (e && e.name) || '')
    return /NotFound/.test(kind) ? 'gone' : !kind || /ClientError|TypeError|^Error$/.test(kind) ? 'unknown' : 'failed'
  }

  async function doing(a, id) {
    const { session } = context.client
    switch (a.do) {
      case 'send':
      case 'queue':
        return submit(a, id)
      case 'interrupt':
        return interrupt(id)
      case 'decide':
        return a.approval !== undefined ? decide(a) : answer(a)
      case 'set': {
        if (a.mode !== undefined) {
          if (!modesNow().includes(a.mode)) return 'unsupported'
          await session.switchAgent({ sessionID: id, agent: MODES[a.mode] })
          return
        }
        const m = modelsNow().slice(0, MAX_CHOICES).find(m => m.name === a.model)
        if (!m) return 'unsupported'
        await session.switchModel({ sessionID: id, model: m.model })
        return
      }
      case 'command': {
        if (!commandsNow().some(c => c.name === a.name)) return 'unsupported'
        const text = a.args ?? ''
        if ((data.location.command.list(at) ?? []).some(c => c.name === a.name)) await session.command({ sessionID: id, name: a.name, text })
        else await session.prompt({ sessionID: id, text: `@${a.name} ${text}`.trim(), skills: [{ id: a.name }], metadata: { lem: a.id } })
        return
      }
    }
    return 'unsupported'
  }

  async function submit({ id: action, do: how, text = '', files }, id) {
    if (files && files.length && remote) return 'unsupported'
    if (how === 'queue') {
      if (queued.size >= MAX_QUEUED) return 'busy'
      queued.add(action)
    }
    const sent = context.client.session.prompt({
      sessionID: id, text: attached(text, files), files: (files ?? []).map(p => ({ uri: pathToFileURL(p).href, name: basename(p) })),
      metadata: { lem: action }, delivery: how === 'queue' ? 'queue' : 'steer',
    })
    if (how !== 'queue') return void await sent
    try {
      await sent
      return LATER
    } catch (e) {
      queued.delete(action)
      throw e
    }
  }

  // interrupt stops the turn as Esc does: what was sent into it goes on at once. What waits for its
  // end would wait for good, so the first of it is sent on.
  async function interrupt(id) {
    if (data.session.status(id) !== 'running') return 'gone'
    const waits = [...pending.values()].filter(p => (p.session ?? id) === id)
    const { interrupted } = await context.client.session.interrupt({ sessionID: id, resume: true })
    if (!interrupted) return 'gone'
    const next = waits.find(p => p.delivery === 'queue')
    if (next && !waits.some(p => p.delivery === 'steer')) await context.client.session.inbox.update({ sessionID: id, inboxID: next.id, delivery: 'steer' }).catch(() => {})
  }

  // decide answers a request by the card it was shown as, in the session that asked. "Always" is the
  // terminal's to say.
  async function decide(a) {
    const [id, request] = [...requests].find(([, r]) => r.card && r.card.id === a.approval) ?? []
    if (!request) return 'gone'
    if (!request.card.choices.includes(a.allow ? 'allow' : 'deny') || (a.allow && a.comment !== undefined)) return 'unsupported'
    request.lem = true
    try {
      await context.client.permission.reply({ sessionID: request.session, requestID: id, decision: a.allow ? 'once' : 'reject', message: a.comment })
    } catch (e) {
      request.lem = false
      throw e
    }
  }

  async function answer(a) {
    const [id, f] = [...forms].find(([, f]) => f.card && f.card.id === a.question) ?? []
    if (!f) return 'gone'
    const given = answersOf(f.form, f.card.questions, a.answers)
    if (!given) return 'invalid'
    f.lem = true
    try {
      await context.client.session.form.reply({ sessionID: f.session, formID: id, answer: given })
    } catch (e) {
      f.lem = false
      throw e
    }
  }

  // first has OpenCode's own home screen send the first message, as if it were typed there: with the
  // agent, the model and the folder chosen there, which are the terminal's to know. What OpenCode takes
  // for something else than a message is not sent.
  function first(a) {
    if (a.do !== 'send' || (a.files && a.files.length)) return 'unsupported'
    if (typed) return 'busy'
    const text = a.text.trim()
    if (text.startsWith('/') || ['exit', 'quit', ':q'].includes(text)) return 'unsupported'
    const field = context.renderer.currentFocusedEditor
    const ready = field && settled() && ui.model.current() && ui.router.current().type === 'home' && context.keymap.mode.current() === 'base'
      && prompt && prompt.sessionID === undefined && prompt.mode === 'normal'
    if (!ready) return 'unsupported'
    if (field.plainText !== '') return 'invalid'
    const now = Date.now()
    // One step, in which nothing can be typed: OpenCode empties the field as it takes the message.
    field.setText(a.text)
    if (field.plainText === a.text) context.keymap.dispatch('prompt.submit')
    if (field.plainText !== '') {
      field.setText('')
      return 'unsupported'
    }
    typed = { action: a.id, text: a.text, at: now }
    return LATER
  }

  // firstEnds says how the first message ended: its session has it, or OpenCode put it back into the
  // field. The session is followed only then, as a conversation told anew has no outcomes owed.
  async function firstEnds(route) {
    const sent = typed
    const ends = code => {
      if (typed !== sent) return
      typed = null
      link.outcome(sent.action, code)
    }
    if (route.type === 'home') {
      const field = context.renderer.currentFocusedEditor
      if (field && field.plainText === sent.text) {
        field.setText('')
        return ends('failed')
      }
    } else if (route.type === 'session') {
      const made = data.session.get(route.sessionID)
      if (made && made.time.created < sent.at) return ends('unknown')
      const page = await context.client.message.list({ sessionID: route.sessionID, limit: PAGE, order: 'desc' }).catch(() => null)
      const came = page && page.data.findLast(m => m.type === 'user')
      if (came) {
        firstSent = came.id
        return ends()
      }
    }
    if (Date.now() - sent.at > MAX_FIRST) ends('unknown')
  }

  const stop = data.listen(({ details }) => quiet(() => heard(details)))
  ui.slot({ append: 'prompt.footer.status', render: input => { prompt = input; return null } })
  const looking = setInterval(() => quiet(look), LOOK)
  looking.unref()
  quiet(look)

  return () => {
    clearInterval(looking)
    clearTimeout(soon)
    leave()
    root = null
    stop()
    link.stop()
  }
}
