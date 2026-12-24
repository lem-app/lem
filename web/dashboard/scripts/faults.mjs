// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whether the tests see a fault: each one of faults/*.json is put in the source, and the test it names has to
// go red. From web/dashboard:
//
//   node scripts/faults.mjs             every fault
//   node scripts/faults.mjs ID...       these
//   node scripts/faults.mjs --browser   what scripts/faults.sh has to put in for a browser: faults/browser/*.json,
//                                       with the spec that runs it, one a line
//   node scripts/faults.mjs --plant ID  the source with that one in it
//
// A fault: id; file, under src/; find, which is there once, and put in its place; test, the file that goes red
// and the full name of the test. With no test yet, the whole suite of its list runs, and those that go red are
// named. The source on the disk is never written: Vite reads the fault in its place.

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startVitest } from 'vitest/node';

const LIMIT_MS = 5 * 60 * 1000;

const listed = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      const { faults, ...list } = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      return faults.map((x) => ({ ...x, ...list }));
    });
const faults = listed('faults');
const inBrowser = listed('faults/browser');

const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The tests that ran and those that failed, with the fault or without. */
async function run({ file, find, put, test, suite }, isPlanted) {
  const path = resolve('src', file);
  let read = false;
  const plant = {
    name: 'lem-fault',
    enforce: 'pre',
    transform(code, id) {
      if (id.split('?')[0] !== path) return null;
      read = true;
      return code.replace(find, () => put);
    },
  };
  const v = await startVitest(
    'test',
    test ? [`src/${test.file}`] : suite,
    {
      watch: false,
      reporters: [{}],
      // It would give one fault the code of the one before.
      fsModuleCache: false,
      // Many run at once: time is no sign of a fault.
      testTimeout: 60_000,
      ...(test && { maxWorkers: 1, testNamePattern: `^${literal(test.name)}$` }),
    },
    { plugins: isPlanted ? [plant] : [], cacheDir: `node_modules/.vite/faults-${process.pid}` },
  );
  const ran = v.state
    .getTestModules()
    .flatMap((m) => [...m.children.allTests()])
    .filter((t) => t.result().state !== 'skipped');
  await v.close();
  if (isPlanted && !read) throw new Error(`src/${file} was never read with the fault in it`);
  return { ran: ran.length, red: ran.filter((t) => t.result().state === 'failed') };
}

function planted({ id, file, find, put }) {
  const source = readFileSync(resolve('src', file), 'utf8');
  const n = source.split(find).length - 1;
  if (n !== 1)
    throw new Error(
      `the "find" of ${id} is ${n} times in src/${file}. Write it anew, so that the same thing goes wrong.`,
    );
  return source.replace(find, () => put);
}

/** What is wrong with the fault or its test, or null. */
async function judge(f) {
  planted(f);
  const { ran, red } = await run(f, true);
  if (!f.test) {
    const names = red.map((t) => `\n    ${relative('src', t.module.moduleId)}: ${t.fullName}`);
    return red.length === 0
      ? 'no test sees it. Write one.'
      : `it has no "test" yet. These go red:${names.join('')}`;
  }
  const { file, name } = f.test;
  if (ran !== 1)
    return `with it, ${ran} tests of src/${file} ran under the name "${name}". Name one, and see that the code loads.`;
  if (red.length === 0) return `"${name}" stays green with it, so nothing holds this any more.`;
  const said = (t) => t.result().errors?.[0]?.message ?? '';
  if (said(red[0]).startsWith('Test timed out'))
    return `"${name}" only runs out of time with it. Have it fail at what is wrong.`;
  const [alone] = (await run(f, false)).red;
  if (alone) return `"${name}" is red without it too: ${said(alone)}`;
  return null;
}

async function main(ids) {
  const strange = ids.filter((id) => !faults.some((f) => f.id === id));
  const twice = faults.filter((f, i) => faults.findIndex((g) => g.id === f.id) !== i).map((f) => f.id);
  if (strange.length + twice.length > 0) {
    if (strange.length > 0) console.error(`faults: faults/*.json has no ${strange.join(', ')}`);
    if (twice.length > 0) console.error(`faults: faults/*.json has two of ${twice.join(', ')}`);
    return 2;
  }
  const todo = faults.filter((f) => ids.length === 0 || ids.includes(f.id));
  const queue = [...todo];
  let bad = 0;
  const one = ({ id }) =>
    new Promise((done) => {
      let said = 'it ended with no answer, or ran for five minutes.';
      const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one', id], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        timeout: LIMIT_MS,
        killSignal: 'SIGKILL',
      });
      p.on('message', (m) => (said = m.no));
      p.on('exit', () => {
        if (said !== null) bad++;
        console.log(said === null ? `red    ${id}` : `WRONG  ${id}: ${said}`);
        done();
      });
    });
  // A whole suite has every core for itself, and one test keeps two busy: with none to spare, what a fault
  // does can come after the test has looked.
  const cores = Number(process.env.VITEST_MAX_WORKERS) || availableParallelism();
  const width = todo.every((f) => f.test)
    ? Number(process.env.LEM_FAULTS_AT_ONCE) || Math.ceil(cores / 2)
    : 1;
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) await one(f);
  };
  await Promise.all(Array.from({ length: width }, worker));
  console.log(`==> faults: ${todo.length - bad} of ${todo.length} seen by the test named for them`);
  return bad === 0 ? 0 : 1;
}

const [option, id] = process.argv.slice(2);
if (option === '--one') {
  const no = await judge(faults.find((f) => f.id === id)).catch((e) => String(e?.message ?? e));
  process.send({ no }, () => process.exit());
} else if (option === '--browser') {
  for (const f of inBrowser) console.log([f.id, f.spec, f.file, f.test].join('\t'));
} else if (option === '--plant') process.stdout.write(planted(inBrowser.find((f) => f.id === id)));
else process.exit(await main(process.argv.slice(2)));
