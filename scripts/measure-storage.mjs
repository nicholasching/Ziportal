// A reproducible logical footprint experiment. Run after building the TypeScript core.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Portal } from '../dist/src/app/portal.js';
import { PreviewRouting } from '../dist/src/app/preview-routing.js';
import { PREVIEW_HEADER, verifyPreviewEndpoint } from '../dist/src/preview/verify.js';
import { hasGitAncestor } from '../dist/src/storage/files.js';

const rounds = 32;
const edits = 5;
const modulePath = 'renderer/app.js';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const size = (path) => lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
const delta = (before, after) => Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]]));

function code(revision) {
  return (
    "document.body.dataset.revision = '" +
    revision +
    "'; if (import.meta.hot) import.meta.hot.accept();"
  ).padEnd(1024);
}

function fixture(root) {
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'renderer'));
  for (let n = 0; n < 24; n++) writeFileSync(join(root, 'data', n + '.bin'), Buffer.alloc(65536, n));
  writeFileSync(
    join(root, 'renderer/index.html'),
    (
      '<!doctype html><head><link rel="stylesheet" href="/styles.css">' +
      '</head><body>Measurement<script type="module" src="/app.js"></script></body>'
    ).padEnd(256),
  );
  writeFileSync(join(root, 'renderer/styles.css'), 'body { color: navy }'.padEnd(256));
  writeFileSync(join(root, modulePath), code(0));
}

function files(root, prefix = '') {
  const entries = [];
  if (!existsSync(root)) return entries;
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const name = prefix + item.name;
    if (item.isDirectory()) entries.push(...files(join(root, item.name), name + '/'));
    else {
      assert.ok(item.isFile(), 'Expected regular files only');
      entries.push([name, size(join(root, item.name))]);
    }
  }
  return entries;
}

function bytes(root) {
  return files(root).reduce((total, [, length]) => total + length, 0);
}

function verifyTree(root, manifest) {
  const actual = files(root).map(([path]) => [path, digest(readFileSync(join(root, path)))]);
  assert.deepEqual(Object.fromEntries(actual), manifest.files);
}

function objects(portal) {
  const found = files(join(portal.state.home, 'objects'));
  return { files: found.length, bytes: found.reduce((total, [, length]) => total + length, 0) };
}

function databaseFiles(portal) {
  const file = join(portal.state.home, 'ziportal.sqlite');
  return { main: size(file), wal: size(file + '-wal'), shm: size(file + '-shm') };
}

function database(portal) {
  return {
    ...databaseFiles(portal),
    rowChanges: portal.state.db.prepare('SELECT total_changes() AS n').get().n,
  };
}

function event(socket, type) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Preview ' + type + ' timed out')), 7000);
    socket.addEventListener(
      type,
      (event) => {
        clearTimeout(timeout);
        resolve(event.data);
      },
      { once: true },
    );
  });
}

async function run(root, source, peer, routing, listener) {
  const checkout = join(root, 'checkout');
  const destination = join(root, 'deployed');
  fixture(checkout);
  const fixtureBytes = bytes(checkout);
  assert.equal(fixtureBytes, 1_574_400);
  const project = source.add(checkout, 'storage-measurement');
  const { id } = project;
  source.policy.trust(id, project.version);
  await peer.pair(listener.url, source.invite([id], true).code, 'Measurement worker');
  peer.policy.trust(id, project.version);
  peer.link(id, { store: destination });
  const client = peer.remote();
  const worker = peer.worker(client, {
    power: () => ({ plugged: true }),
    sample: () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 }),
  });

  const metadata = () => {
    const meta = readdirSync(root).find((name) => name.startsWith('.ziportal-'));
    return meta && join(root, meta);
  };
  const retained = () => {
    const meta = metadata();
    if (!meta) return [];
    return readdirSync(meta)
      .filter((name) => name.startsWith('slot-'))
      .map((name) => join(meta, name));
  };
  const footprint = () => ({
    active: bytes(destination),
    retained: retained().reduce((sum, path) => sum + bytes(path), 0),
    scratch: bytes(join(peer.state.home, 'scratch')),
    preview: bytes(join(source.state.home, 'preview')),
    ports: bytes(join(source.state.home, 'preview-ports')),
    owner: metadata() ? size(join(metadata(), 'owner')) : 0,
  });
  const state = () => ({
    coordinatorObjects: objects(source),
    workerObjects: objects(peer),
    coordinatorDb: database(source),
    workerDb: database(peer),
    footprint: footprint(),
  });
  const initial = state();
  let prior = initial;
  const phases = [];
  async function measure(phase, body) {
    const extra = await body();
    const current = state();
    const growth = Object.fromEntries(Object.keys(current).map((k) => [k, delta(prior[k], current[k])]));
    phases.push({ phase, ...extra, ...growth });
    prior = current;
    return growth;
  }

  const idle = async (count = rounds) => {
    for (let i = 0; i < count; i++) {
      assert.equal(await worker.tick(), null);
      assert.ok(source.queue.workers(id).some((w) => w.id === client.workerId && w.online));
    }
  };
  await measure('quiet reads', async () => {
    for (let i = 0; i < rounds; i++) {
      source.queue.workers(id);
      peer.project(id);
    }
  });
  await measure('first empty poll', () => idle(1));
  await measure('empty worker polls', idle);
  const refresh = async () => {
    source.reconcile(id);
    await peer.bridge.maintain();
  };
  await measure('first catalog check', refresh);
  await measure('catalog refreshes', async () => {
    for (let i = 0; i < rounds; i++) await refresh();
  });

  const versions = [];
  async function deploy(revision, repeat = false) {
    const phase = repeat ? 'unchanged' : revision ? 'edit ' + revision : 'first sync';
    const growth = await measure(phase, async () => {
      if (revision) writeFileSync(join(checkout, modulePath), code(revision));
      // Publish performs capture. Unchanged capture deliberately avoids a second publication record.
      const snapshotId = repeat ? source.capture(id).id : source.publish(id, phase).snapshotId;
      const manifest = source.storage.manifest(id, snapshotId);
      const result = await peer.sync(id, true);
      assert.equal(result.snapshotId, snapshotId);
      assert.equal(result.removedFiles, 0);
      assert.deepEqual(peer.storage.manifest(id, snapshotId), manifest);
      verifyTree(destination, manifest);
      if (!repeat) versions.push(manifest);
      else assert.equal(snapshotId, versions.at(-1).id);
      const slots = retained();
      assert.equal(slots.length, Math.min(2, versions.length - 1));
      for (const old of versions.slice(-3, -1)) {
        const copy = slots.find(
          (path) => digest(readFileSync(join(path, modulePath))) === old.files[modulePath],
        );
        assert.ok(copy, 'Expected the earlier revision in a retained slot');
        verifyTree(copy, old);
      }
      return { changedFiles: result.changedFiles, sourceBytes: result.writtenBytes };
    });
    const expected = repeat
      ? { files: 0, bytes: 0 }
      : revision
        ? { files: 1, bytes: 1024 }
        : { files: 27, bytes: fixtureBytes };
    assert.deepEqual(growth.coordinatorObjects, expected);
    assert.deepEqual(growth.workerObjects, expected);
    assert.equal(phases.at(-1).changedFiles, expected.files);
    assert.equal(phases.at(-1).sourceBytes, expected.bytes);
  }
  await deploy(0);
  await deploy(0, true);
  for (let revision = 1; revision <= edits; revision++) await deploy(revision);

  const current = versions.at(-1);
  let scratch;
  try {
    await measure('scratch copy', () => {
      scratch = peer.storage.workspace(id, current.id);
      verifyTree(scratch.path, current);
      assert.equal(bytes(scratch.path), fixtureBytes);
      assert.equal(bytes(scratch.profile), 0);
    });
    await measure('scratch mutation', () => {
      writeFileSync(join(scratch.path, modulePath), code(9));
      writeFileSync(join(scratch.profile, 'probe'), Buffer.alloc(256));
      verifyTree(checkout, current);
      verifyTree(destination, current);
      const original = peer.storage.readBlob(id, current.id, current.files[modulePath]);
      assert.equal(original.toString(), code(edits));
      return { mutationBytes: 1280 };
    });
  } finally {
    if (scratch) await measure('scratch cleanup', () => scratch.dispose());
  }
  assert.equal(footprint().scratch, 0);

  const [session] = peer.bridge.sessions(id);
  let socket, get;
  await measure('preview open', async () => {
    const endpoint = await client.request(id, 'preview.open', { id: session.id });
    const origin = await verifyPreviewEndpoint(endpoint, listener.url);
    const headers = { [PREVIEW_HEADER]: endpoint.token };
    get = async (route, accept = '*/*') => {
      const response = await fetch(origin + '/' + route, {
        headers: { ...headers, accept },
        redirect: 'error',
        signal: AbortSignal.timeout(7000),
      });
      assert.equal(response.status, 200);
      return response.text();
    };
    assert.match(await get(''), /@vite\/client/);
    const token = (await get('@vite/client')).match(/const wsToken = "([^"]+)"/)?.[1];
    assert.ok(token);
    socket = new WebSocket(origin.replace(/^http:/, 'ws:') + '/?token=' + token, {
      protocols: ['vite-hmr'],
      headers: { ...headers, origin },
    });
    assert.equal(JSON.parse(await event(socket, 'message')).type, 'connected');
    assert.ok((await get('app.js')).includes("revision = '" + edits + "'"));
    assert.match(await get('styles.css', 'text/css'), /navy/);
  });
  await measure('empty polls with preview', idle);
  await measure('unpublished hot update', async () => {
    const update = event(socket, 'message');
    writeFileSync(join(checkout, modulePath), code(edits + 1));
    assert.match(await update, /js-update/);
    assert.ok((await get('app.js?t=1')).includes("revision = '" + (edits + 1) + "'"));
    verifyTree(destination, current);
    assert.equal(source.storage.latest(id, true).snapshotId, current.id);
    return { rendererBytes: 1024 };
  });
  await measure('preview close', async () => {
    const closed = event(socket, 'close');
    await client.request(id, 'preview.release', { id: session.id });
    await closed;
    await routing.host.close(session.id);
    assert.equal(footprint().preview, 0);
  });
  await listener.close();
  await measure('offline rollback', async () => {
    const result = await peer.rollback(id);
    assert.equal(result.snapshotId, versions.at(-2).id);
    assert.equal(result.previousId, current.id);
    verifyTree(destination, versions.at(-2));
    assert.equal(readFileSync(join(checkout, modulePath), 'utf8'), code(edits + 1));
    return { changedFiles: result.changedFiles, sourceBytes: result.writtenBytes };
  });

  const updated = phases.filter((row) => row.phase.startsWith('edit '));
  const summary = {
    edits,
    fullCopiesBytes: edits * fixtureBytes,
    changedBytes: updated.reduce((sum, row) => sum + row.sourceBytes, 0),
    coordinatorNewObjectBytes: updated.reduce((sum, row) => sum + row.coordinatorObjects.bytes, 0),
    workerNewObjectBytes: updated.reduce((sum, row) => sum + row.workerObjects.bytes, 0),
  };
  return {
    host: {
      os: process.platform,
      arch: process.arch,
      node: process.versions.node,
      sqlite: process.versions.sqlite,
    },
    fixture: { files: files(checkout).length, bytes: fixtureBytes, rounds },
    summary,
    initial,
    phaseDeltas: phases,
    final: prior,
  };
}

function print(report) {
  if (process.argv.includes('--json')) return console.log(JSON.stringify(report, null, 2));
  const { host, fixture, summary, phaseDeltas, final, afterClose } = report;
  console.log([host.os, host.arch, 'Node ' + host.node, 'SQLite ' + host.sqlite].join(' · '));
  console.log(
    fixture.files +
      ' files · ' +
      fixture.bytes +
      ' source bytes · ' +
      fixture.rounds +
      ' rounds per idle phase',
  );
  console.log('Each phase shows changes in logical bytes. The two object stores are measured separately.');
  console.table(
    phaseDeltas.map((row) => ({
      phase: row.phase,
      files: row.changedFiles ?? '-',
      source: row.sourceBytes ?? '-',
      'new objects C/W': row.coordinatorObjects.files + '/' + row.workerObjects.files,
      'object bytes C/W': row.coordinatorObjects.bytes + '/' + row.workerObjects.bytes,
      active: row.footprint.active,
      retained: row.footprint.retained,
      scratch: row.footprint.scratch,
      preview: row.footprint.preview,
    })),
  );
  console.log('SQLite length changes and row counters for the coordinator (C) and worker (W)');
  console.table(
    phaseDeltas.map(({ phase, coordinatorDb: c, workerDb: w }) => ({
      phase,
      'C main': c.main,
      'C WAL': c.wal,
      'C rows': c.rowChanges,
      'W main': w.main,
      'W WAL': w.wal,
      'W rows': w.rowChanges,
    })),
  );
  console.log('Edit comparison in bytes', summary);
  console.log('Final logical lengths before closing databases', final);
  console.log('Database lengths after close', afterClose);
  console.log('Use --json for all counters. Logical lengths cannot measure physical disk writes.');
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-measure-')));
let source, peer, routing, listener, report;
try {
  assert.ok(!hasGitAncestor(root), 'Use a temporary directory outside any Git checkout');
  assert.ok(
    !process.versions.electron &&
      (!process.env.ZIPORTAL_NODE || process.env.ZIPORTAL_NODE === process.execPath),
    'Run with Node and no alternate ZIPORTAL_NODE so the fixture needs no external runtime probes',
  );
  source = new Portal(join(root, 'source'));
  peer = new Portal(join(root, 'worker'));
  routing = new PreviewRouting(source);
  listener = await source.serve();
  report = await run(root, source, peer, routing, listener);
  listener = undefined;
} finally {
  try {
    await Promise.allSettled([listener?.close(), routing?.close()]);
    peer?.close();
    source?.close();
    if (report) report.afterClose = { coordinatorDb: databaseFiles(source), workerDb: databaseFiles(peer) };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
print(report);
