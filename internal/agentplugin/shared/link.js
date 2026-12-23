// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An adapter's end of its line to Lem's engine, and what every adapter's words are cut and shaped
// by. It knows nothing of any one agent. The engine is reached through a program of Lem's, started
// by the agent's own process, which is how the engine knows the terminal: `lem agent-link`, one
// JSON object a line, both ways. claude/lem-agent/hooks/register.js is the same line's other user.

import { spawn } from 'node:child_process'

// By its full path: what the agent's project sets may include PATH.
const HELPER = ['/bin/sh', '-c', 'exec "$HOME/.local/lib/lem/current/lem" agent-link']
export const MAX_TEXT = 128 * 1024
export const MAX_RESULT = 64 * 1024
export const MAX_INPUT = 64 * 1024
export const MAX_FIELD = 4096
export const MAX_NAME = 256
const MAX_DEPTH = 32
const MAX_TITLE = 512
// What may wait for the helper, which empties its input whatever the engine does.
const MAX_WAITING = 8 * 1024 * 1024
// What of a session is told at its start, well under what may wait.
const MAX_HISTORY = 4 * 1024 * 1024
export const MAX_HISTORY_EVENTS = 4000
// The helper says little: what comes down without an end is none of its lines.
const MAX_LINE = 1024 * 1024
// A helper says it is alive every 10 s: one that is silent for five of these looks hangs.
const LOOK = 10000
const MAX_SILENT = 5
const MIN_WAIT = 4000
const MAX_WAIT = 30000
const MAX_TRIES = 4

// quiet keeps a fault in here from the agent.
export function quiet(f) {
  try {
    const r = f()
    if (r && typeof r.catch === 'function') r.catch(() => {})
  } catch {
    // Lem's view is then less than whole; the session is not touched.
  }
}

// openLink starts the helper and keeps one. begin is called whenever the session is to be told from
// its start, which tell does; act with each thing asked for in Lem.
export function openLink({ begin, act }) {
  let child = null
  let link = 0
  let live = false
  let stopped = false
  let full = false
  let tries = 0
  let wait = MIN_WAIT
  let retry = null

  function send(m) {
    if (!child || full) return
    const line = JSON.stringify(m) + '\n'
    if (child.stdin.writableLength + bytes(line) > MAX_WAITING) {
      // The session is told again from its start once there is room.
      full = true
      live = false
      return
    }
    child.stdin.write(line)
  }

  function start() {
    const began = Date.now()
    const it = spawn(HELPER[0], HELPER.slice(1), { detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    child = it
    let silent = null
    let rest = ''
    let over = false
    const look = setInterval(() => {
      if (silent !== null && ++silent > MAX_SILENT) it.kill('SIGKILL')
    }, LOOK)
    look.unref()
    const ended = code => {
      if (over) return
      over = true
      clearInterval(look)
      child = null
      link = 0
      live = false
      full = false
      // It ends by itself where there can be no link; otherwise it was killed, or is not there.
      if (stopped || code === 0 || ++tries >= MAX_TRIES) return
      if (Date.now() - began > 2 * MAX_WAIT) wait = MIN_WAIT
      retry = setTimeout(() => quiet(start), wait)
      retry.unref()
      wait = Math.min(2 * wait, MAX_WAIT)
    }
    it.on('error', () => ended(1))
    it.on('close', code => ended(code))
    it.stdin.on('error', () => {})
    it.stdin.on('drain', () => {
      if (!full || child !== it) return
      full = false
      if (link) quiet(begin)
    })
    it.stdout.setEncoding('utf8')
    it.stdout.on('data', text => {
      if (child !== it) return
      if (silent !== null) silent = 0
      const lines = (rest + text).split('\n')
      rest = lines.pop()
      if (rest.length > MAX_LINE) {
        stop()
        return
      }
      for (const l of lines) {
        quiet(() => {
          const m = JSON.parse(l)
          if (m.t === 'alive') silent = 0
          else if (m.t === 'linked') {
            link = m.n
            live = false
            tries = 0
            return begin()
          } else if (m.t === 'unlinked') {
            link = 0
            live = false
          } else if (m.t === 'do') return act(m)
        })
      }
    })
  }

  function stop() {
    stopped = true
    clearTimeout(retry)
    if (!child) return
    child.stdin.end()
    child.kill()
    child = null
    link = 0
    live = false
  }

  quiet(start)
  return {
    stop,
    linked: () => link !== 0,
    live: () => live,
    // tell sends the session from its start. What happens after it is sent as it happens.
    tell({ session, conv, can, cut, title, history, state }) {
      if (!link) return
      const last = newest(history)
      send({ t: 'begin', n: link, session, conv, can, cut: cut || last.length < history.length })
      for (const event of last) send({ t: 'event', event })
      send({ t: 'event', event: state })
      if (title) send({ t: 'title', title: cutBytes(title, MAX_TITLE) })
      send({ t: 'live' })
      live = !full
    },
    emit(event) {
      if (live) send({ t: 'event', event })
    },
    // still ends the telling: nothing more of it is said until the next is whole.
    still() {
      live = false
    },
    title(text) {
      if (live) send({ t: 'title', title: cutBytes(text, MAX_TITLE) })
    },
    outcome(re, code) {
      send({ t: 'outcome', re, ok: code === undefined, code })
    },
  }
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

export function bytes(text) {
  return Buffer.byteLength(text)
}

function cutBytes(text, max) {
  let out = ''
  let size = 0
  for (const c of text) {
    size += bytes(c)
    if (size > max) break
    out += c
  }
  return out
}

// named is a name as the engine takes one: never cut, as a part of it would be another name.
export function named(s) {
  return typeof s === 'string' && s !== '' && bytes(s) <= MAX_NAME ? s : undefined
}

// field is whether a card can show a text whole.
export function field(s, empty) {
  return typeof s === 'string' && (empty || s.trim() !== '') && bytes(s) <= MAX_FIELD
}

// choice is whether an option's words can come back as an answer. The engine ends a link that offers
// one it could not take: blank, or with a control character other than a tab and a line's end. Half a
// character becomes another on the way there, and so two labels might become one.
export function choice(s) {
  return field(s) && s.isWellFormed() && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(s)
}

// --- events ---
//
// JSON leaves out a member that is undefined, and the engine refuses one it does not know.

export function itemID(id) {
  return String(id).replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 128) || '-'
}

export function message({ id, role, text, done, at, agent, source }) {
  return { kind: 'message', id: itemID(id), at, role, text: text.slice(0, MAX_TEXT), done, agent, source, cut: text.length > MAX_TEXT || undefined }
}

export function tool({ id, name, input, state, at, agent }) {
  const long = input !== undefined && !whole(input)
  return { kind: 'tool', id: itemID(id), at, name: named(name) || '-', input: long ? undefined : input, state, agent, cut: long || undefined }
}

export function result({ id, state, text, patch }) {
  const long = patch !== undefined && bytes(JSON.stringify(patch)) > MAX_INPUT
  return { kind: 'result', id: itemID(id), state, text: text.slice(0, MAX_RESULT), patch: long ? undefined : patch, cut: long || text.length > MAX_RESULT || undefined }
}

// approval is a card that can be allowed only as it is shown: with all of the call, or to be denied
// alone.
export function approval({ id, tool, name, input, reason, at, known }) {
  const cut = !known || !whole(input)
  return {
    kind: 'approval', id: itemID(id), at, tool: itemID(tool), name, input: whole(input) ? input : undefined, reason: reason.slice(0, MAX_FIELD),
    state: 'open', choices: cut ? ['deny'] : ['allow', 'deny'], cut: cut || undefined,
  }
}

function whole(input) {
  const text = JSON.stringify(input)
  return text !== undefined && bytes(text) <= MAX_INPUT && depthOf(input) <= MAX_DEPTH
}

// How deep a value nests its arrays and objects, counted no further than past the bound.
function depthOf(v, d = 0) {
  if (d > MAX_DEPTH || v === null || typeof v !== 'object') return d
  let most = d + 1
  for (const x of Object.values(v)) most = Math.max(most, depthOf(x, d + 1))
  return most
}

// What the Agent view reads of a call to draw it by name, for each name it draws. Any other call it
// shows as it is, all of it.
const FILE = ['file_path', 'notebook_path', 'path']
const EDIT = [...FILE, 'old_string', 'new_string', 'new_source', 'edits']
export const DRAWN = {
  Bash: ['command', 'description'], Edit: EDIT, MultiEdit: EDIT, NotebookEdit: EDIT, Write: [...FILE, 'content'],
  Read: FILE, NotebookRead: FILE, LS: FILE, WebFetch: ['url'],
  Glob: ['pattern', 'query'], Grep: ['pattern', 'query'], WebSearch: ['pattern', 'query'], ToolSearch: ['pattern', 'query'],
  Agent: ['description', 'prompt'], Task: ['description', 'prompt'],
}

// drawn is a call in the page's words: to is its name there, and words the name there of each member
// the program acts on. Where the input has anything else the page would read, a drawing could show
// what is not done, and the call is shown under the agent's own name for it.
export function drawn({ name, to, words, input }) {
  if (input === undefined) return { name: to, input }
  if (!isObject(input) || Object.keys(input).some(k => !Object.hasOwn(words, k) && DRAWN[to].includes(k))) return { name: plain(name), input }
  return { name: to, input: Object.fromEntries(Object.entries(input).map(([k, v]) => [Object.hasOwn(words, k) ? words[k] : k, v])) }
}

// plain is a name the page has no drawing for.
export function plain(name) {
  return Object.hasOwn(DRAWN, name) ? `the tool ${name}` : name
}

export const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// --- files ---

// attached is a message with the files that came with it: their absolute paths after its words,
// each one word as a shell reads it. The Agent view reads these paths back off the end to show them
// as files.
export function attached(text, files) {
  if (!Array.isArray(files) || !files.length) return text
  const list = files.map(shellWord).join(' ')
  return text.trim() ? `${text.trimEnd()} ${list}` : list
}

// A path as one word to a shell, as the terminal of the Lem page quotes one it types: as it is
// when nothing in it is special, else in single quotes, with a quote, a backslash and a ! each
// outside them behind a backslash.
function shellWord(p) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/['\\!]/g, c => `'\\${c}'`)}'`
}

// hunks reads the unified diff of one file; undefined for what is none.
export function hunks(diff) {
  if (typeof diff !== 'string') return undefined
  const out = []
  let hunk = null
  let left = 0
  let right = 0
  const lines = diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    if (left > 0 || right > 0) {
      const sign = line[0]
      if (sign === '\\') continue
      if (sign !== ' ' && sign !== '-' && sign !== '+') return undefined
      if (sign !== '+') left--
      if (sign !== '-') right--
      if (left < 0 || right < 0) return undefined
      hunk.lines.push(line)
      continue
    }
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (at) {
      hunk = { oldStart: +at[1], oldLines: +(at[2] ?? 1), newStart: +at[3], newLines: +(at[4] ?? 1), lines: [] }
      left = hunk.oldLines
      right = hunk.newLines
      out.push(hunk)
    } else if (hunk && !line.startsWith('\\')) return undefined
  }
  return out.length && left === 0 && right === 0 ? out : undefined
}
