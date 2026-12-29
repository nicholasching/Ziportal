#!/usr/bin/env node
import { Command, Option } from 'commander';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { captureOrigin, Codex } from './adapters/codex.js';
import { Portal, type Dispatch } from './app/portal.js';
import {
  Companion,
  liveWorkers,
  maintenance,
  pairedClient,
  Presence,
  untilStopped,
} from './app/companion.js';
import { workerEnvironment } from './app/prerequisites.js';
import { configurePreview, previewSetup } from './preview/setup.js';
import { adapters } from './preview/options.js';
import { PreviewRouting } from './app/preview-routing.js';
import { Requests } from './app/requests.js';
import {
  autoCapacity,
  detectPower,
  getWorkerSettings,
  hostEnvironment,
  sampleHost,
  ProtocolError,
  setWorkerSettings,
  type Target,
  type WorkerSettings,
} from './queue/index.js';

const program = new Command()
  .name('ziportal')
  .version('0.1.23')
  .description('Coordinate local and paired devices, trusted checks, previews and offline snapshots.')
  .option('-p, --project <id-or-name>', 'enrolled project, inferred from the current checkout')
  .option('--home <path>', 'private application data directory')
  .option('--json', 'compact structured output');
let portal: Portal;
program.hook('preAction', () => {
  portal = new Portal(program.opts().home);
});
const print = (data: unknown) => console.log(JSON.stringify(data ?? null, null, program.opts().json ? 0 : 2));
const current = (name?: string) => portal.project(name ?? program.opts().project);
const origin = () => captureOrigin(portal.state.hostId, process.env.CODEX_THREAD_ID);
const signal = () => {
  const control = new AbortController();
  process.once('SIGINT', () => control.abort());
  process.once('SIGTERM', () => control.abort());
  return control.signal;
};
const platform = () =>
  new Option('--target <platform>', 'required operating system').choices([
    'any',
    'macos',
    'windows',
    'linux',
  ]);
function dispatch(cmd: Command) {
  return cmd
    .addOption(platform())
    .option('--arch <architecture>')
    .option('--device <id>')
    .option('--toolchain <id>')
    .option('--desktop', 'require an interactive desktop')
    .option('--include-untracked', 'include nonignored untracked files')
    .addOption(
      new Option('--notify <mode>', 'local notification, Codex follow-up, or failures only')
        .choices(['local', 'codex', 'failures'])
        .default('local'),
    );
}
type Options = Partial<Target> & {
  target?: Target['platform'];
  device?: string;
  includeUntracked?: boolean;
  notify?: Dispatch['mode'];
};
function target(o: Options): Target {
  return {
    platform: o.target ?? 'any',
    arch: o.arch,
    workerId: o.device,
    desktop: o.desktop,
    toolchain: o.toolchain,
  };
}
const dispatchOptions = (o: Options): Dispatch => ({
  origin: origin(),
  mode: o.notify,
  capture: { includeUntracked: o.includeUntracked },
});

const projects = program.command('project').description('Manage tracked projects and local folders');
projects
  .command('add [path]')
  .option('--name <name>')
  .action((path = '.', o) => print(portal.add(resolve(path), o.name)));
projects.command('list').action(() => print(portal.policy.list()));
projects
  .command('remove <id-or-name>')
  .description('Stop tracking a project and keep all files on disk')
  .action((project) => print(portal.removeProject(project)));
projects.command('current').action(() => print(current()));
projects
  .command('link <name>')
  .option('--store <folder>')
  .option('--checkout <folder>')
  .action((name, o) =>
    print(
      portal.link(name, { store: o.store && resolve(o.store), checkout: o.checkout && resolve(o.checkout) }),
    ),
  );
projects
  .command('trust <name>')
  .requiredOption('--revision <number>')
  .description('Trust the reviewed recipe on this device')
  .action((name, o) => print(portal.policy.trust(name, Number(o.revision))));
projects
  .command('distrust <name>')
  .requiredOption('--revision <number>')
  .description('Withdraw local project trust and disable incoming preview requests')
  .action((name, o) => print(portal.removeTrust(name, Number(o.revision))));
projects.command('refresh').action(async () => {
  await portal.bridge.refresh();
  print(portal.policy.list());
});

dispatch(
  program.command('submit [check]').description('Submit fixture.pass or fixture.fail without waiting'),
).action(async (check = 'fixture.pass', o) => {
  const p = current();
  if (p.authority) return print(portal.submit(p.id, check, target(o), dispatchOptions(o)));
  if (!['fixture.pass', 'fixture.fail'].includes(check) || o.notify !== 'local')
    throw new Error('Only local notifications for remote fixtures.');
  const request = portal.bridge.enqueue(p.id, check, target(o));
  try {
    await portal.bridge.sendPending(p.id);
  } catch (err) {
    if (err instanceof ProtocolError && err.status < 500) throw err;
    // Keep this request available by its original ID until the companion reconnects.
  }
  const saved = portal.bridge.requests(p.id).find((r) => r.id === request.id)!;
  print({ ...saved, ...(!saved.jobId && { status: 'pending', queuedLocally: true }) });
});
program
  .command('list')
  .description('List pending and completed jobs')
  .action(async () => {
    const p = current();
    if (p.authority) return print(portal.reconcile(p.id));
    try {
      print(await portal.bridge.jobs(p.id));
    } catch (err) {
      if (err instanceof ProtocolError && err.status === 403) throw err;
      print({
        offline: true,
        cached: portal.state.get('jobs.' + p.id) ?? [],
        requests: portal.bridge.requests(p.id),
      });
    }
  });

function resolveJob(projectId: string, id: string) {
  const request = portal.bridge.requests(projectId).find((r) => r.id === id);
  if (request && !request.jobId && request.workerId !== portal.credentials()?.workerId) {
    throw new Error('This unsent request belongs to a previous pairing. Submit a new request.');
  }
  return request ? request.jobId : id;
}

program
  .command('cancel [job]')
  .description('Cancel waiting checks on the coordinator. Running checks finish normally.')
  .option('--plan <id>', 'only waiting checks exclusive to this dispatched plan')
  .option('--all-pending', 'all waiting checks in this project, across plans and agents')
  .option('--dry-run', 'list affected checks without cancelling them')
  .action((jobId, o) => {
    if ([jobId, o.plan, o.allPending].filter((value) => value !== undefined).length !== 1)
      throw new Error('Specify exactly one of JOB_ID, --plan PLAN_ID or --all-pending.');
    const scope = o.allPending
      ? { allPending: true as const }
      : o.plan !== undefined
        ? { planId: o.plan }
        : { jobId };
    print(portal.cancelPending(current().id, scope, !!o.dryRun));
  });
program
  .command('replan <plan>')
  .description('Inspect a replacement plan for the current checkout and policy')
  .option('--run', 'reserve and dispatch the replacement')
  .action(async (id, o) => {
    const p = current();
    print(portal.replan(p.id, id, !!o.run, { origin: origin(), workers: await liveWorkers(portal, p.id) }));
  });

program.command('inspect <job>').action(async (id) => {
  const p = current();
  const jobId = p.authority ? id : resolveJob(p.id, id);
  if (!jobId) return print({ id, status: 'pending', queuedLocally: true, attempts: [] });
  const inspection = await portal.bridge.inspect(p.id, jobId);
  if (!inspection) throw new Error('Job not found in this project.');
  print(inspection);
});
program
  .command('result <job>')
  .option('--wait <seconds>', 'wait briefly for a running job', '0')
  .action(async (id, o) => {
    const p = current();
    const seconds = Number(o.wait);
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Enter a nonnegative wait in seconds.');
    const deadline = Date.now() + Math.min(60, seconds) * 1000;
    for (;;) {
      const jobId = p.authority ? id : resolveJob(p.id, id);
      if (p.authority) portal.reconcile(p.id, 0);
      const inspection = jobId ? await portal.bridge.inspect(p.id, jobId) : null;
      if (jobId && !inspection) throw new Error('Job not found in this project.');
      const job = inspection?.job;
      if (job && (job.status === 'passed' || job.status === 'failed')) {
        const result = await portal.bridge.result(p.id, job.id);
        if (
          !result ||
          result.status !== job.status ||
          result.attemptId !== job.attemptId ||
          result.snapshotId !== job.snapshotId
        )
          throw new Error('Stored result does not match this job.');
        if (p.authority) portal.delivery.consume(p.id, job.id, origin());
        if (result.status === 'failed') process.exitCode = 1;
        return print(result);
      }
      if (job?.status === 'superseded' || job?.status === 'cancelled') {
        process.exitCode = 2;
        return print({ id: job.id, status: job.status, supersededBy: job.supersededBy, planId: job.planId });
      }
      if (Date.now() >= deadline || job?.status === 'exhausted') {
        process.exitCode = 2;
        return print(
          job ? { id: job.id, status: job.status } : { id, status: 'pending', queuedLocally: true },
        );
      }
      await delay(Math.min(300, deadline - Date.now()));
    }
  });

dispatch(program.command('plan').description('Inspect selection reasons, or reserve and dispatch the plan'))
  .addOption(
    new Option('--milestone <kind>').choices(['routine', 'full', 'stage', 'release']).default('routine'),
  )
  .option('--lineage <name>')
  .option('--extra <checks...>')
  .option('--run', 'reserve and dispatch')
  .action(async (o) => {
    const specific = o.target || o.device || o.arch || o.desktop || o.toolchain;
    print(
      portal.plan(
        current().id,
        {
          milestone: o.milestone,
          lineage: o.lineage,
          reserve: !!o.run,
          extra: o.extra,
          targets: specific ? [target(o)] : undefined,
        },
        { ...dispatchOptions(o), workers: await liveWorkers(portal, current().id) },
      ),
    );
  });
program
  .command('gate <plan>')
  .option('--confirm-visual', 'record a completed manual review')
  .action((id, o) => {
    const p = current().id;
    if (o.confirmVisual) portal.policy.confirm(p, id);
    const gate = portal.gate(p, id);
    if (!gate.pending.length) portal.delivery.consume(p, id, origin());
    print(gate);
    if (!gate.verified) process.exitCode = 2;
  });

const rules = program.command('rules').description('Check, compare and approve deterministic rule changes');
rules.command('show').action(() => print(portal.policy.policy(current().id)));
rules.command('inventory').action(() => print(portal.policy.inventory(current().id)));
rules
  .command('source-candidates')
  .description('List eligible filtered source files and SHA-256 fingerprints for local review')
  .action(() => {
    const p = current();
    print(portal.policy.sourceCandidates(p.id, p.version));
  });
rules.command('check').action(() => {
  const p = current();
  print({ findings: portal.policy.check(p.id, portal.capture(p.id)), reviews: portal.policy.reviews(p.id) });
});
rules
  .command('propose <recipe-json>')
  .action((file) => print(portal.policy.propose(current().id, JSON.parse(readFileSync(file, 'utf8')))));
rules.command('proposals').action(async () => {
  const p = current();
  if (p.authority) return print(portal.policy.proposals(p.id));
  await portal.bridge.refresh(p.id);
  if (!portal.bridge.remoteApprovals(p.id)) throw new Error('Admin access is required on this project.');
  print(portal.bridge.remoteProposals(p.id));
});
rules.command('approve <proposal>').action(async (id) => {
  const p = current();
  if (p.authority) return print(portal.policy.approve(p.id, id));
  await portal.bridge.refresh(p.id);
  await portal.bridge.approveRemote(p.id, id, p.version);
  print(portal.project(p.id));
});
rules.command('retire <review>').action((id) => print(portal.policy.retire(current().id, id)));

program
  .command('publish <name>')
  .option('--plan <id>', 'publish an exact verified plan')
  .option('--preview', 'explicitly publish an unverified checkpoint')
  .action((name, o) => {
    if (!!o.preview === !!o.plan) throw new Error('Select --plan <id> or --preview.');
    print(portal.publish(current().id, name, o.plan));
  });
program
  .command('sync [name]')
  .option('--preview', 'allow the newest unverified publication')
  .action(async (name, o) => print(await portal.sync(current(name).id, o.preview)));
program.command('rollback [name]').action(async (name) => print(await portal.rollback(current(name).id)));
program
  .command('recover [name]')
  .description('Finish an interrupted activation or restore the previous copy offline')
  .action((name) => print(portal.recover(current(name).id)));
program
  .command('snapshot')
  .description('Show local snapshot revision and the previous recovery point')
  .action(() => {
    const p = current();
    if (!p.store) throw new Error('No local snapshot folder.');
    print(portal.storage.status(p.id, p.store));
  });

program
  .command('serve')
  .description('Serve the private coordinator, local only by default')
  .option('--host <address>', 'loopback or tailnet IP', '127.0.0.1')
  .option('--port <number>', 'listen port', '45822')
  .option('--cert <file>')
  .option('--key <file>')
  .option('--tailnet', 'allow HTTP over encrypted Tailscale')
  .option('--worker', 'also run a local companion')
  .action(async (o) => {
    if (!!o.cert !== !!o.key) throw new Error('Both --cert and --key are required for TLS.');
    const stop = signal();
    const routing = new PreviewRouting(portal, o.host);
    const server = await portal.serve({
      host: o.host,
      port: Number(o.port),
      allowTailnetHttp: !!o.tailnet,
      tls: o.cert ? { cert: readFileSync(o.cert), key: readFileSync(o.key) } : undefined,
    });
    const companion = o.worker ? new Companion(portal) : undefined;
    const presence = !companion ? new Presence(portal) : undefined;
    try {
      await presence?.start();
      await companion?.update();
      print({ url: server.url });
      await untilStopped(stop, async () => {
        await companion?.update();
        routing.checkRevocations();
        await maintenance(portal).catch((e: Error) => console.error(e.message));
      });
    } finally {
      await companion?.close();
      await presence?.close();
      await server.close();
      await routing.close();
    }
  });
program
  .command('invite')
  .option('--share-source', 'grant snapshot, preview and approved project check access')
  .option('--also <projects...>', 'grant the same access to these additional enrolled projects')
  .action((o) => print(portal.invite([current().id, ...(o.also ?? [])], !!o.shareSource)));
program
  .command('cancel-invite <invitation>')
  .description('Invalidate an unused one-time pairing code')
  .action((id) => print({ canceled: portal.cancelInvite(id) }));
program
  .command('pair <url>')
  .requiredOption('--name <label>')
  .option('--tailnet')
  .option('--code <secret>', 'one-time invite, defaults to ZIPORTAL_PAIR_CODE')
  .action(async (url, o) => {
    const code = o.code ?? process.env.ZIPORTAL_PAIR_CODE;
    if (!code) throw new Error('Supply the one-time code via ZIPORTAL_PAIR_CODE or --code.');
    const paired = !!portal.credentials();
    try {
      print(await portal.pair(url, code, o.name, !!o.tailnet));
    } catch (err) {
      if (!paired && portal.credentials()) {
        throw new Error(
          'Pairing saved. Retry the catalog with “ziportal project refresh” or run “ziportal disconnect”.',
        );
      }
      throw err;
    }
  });
program
  .command('disconnect')
  .description('Forget this coordinator and retain cached projects and snapshots')
  .action(() => {
    const previous = portal.credentials()?.workerId;
    portal.disconnect();
    print({ disconnected: !!previous, workerId: previous });
  });
program.command('devices').action(async () => {
  const p = current();
  const devices = await liveWorkers(portal, p.id);
  print(
    devices.map((device) =>
      p.authority && device.invitationId && !device.revoked
        ? { ...device, role: portal.bridge.remoteApprovals(p.id, device.id) ? 'admin' : 'runner' }
        : device,
    ),
  );
});
program
  .command('device-role [device]')
  .description('Show the role for this project or assign it from the coordinator')
  .addOption(
    new Option('--set <role>', 'Admin approvals trust the revision on this coordinator').choices([
      'admin',
      'runner',
    ]),
  )
  .action(async (id, options) => {
    const p = current();
    if (!p.authority) {
      if (id || options.set) throw new Error('Assign device roles on the coordinator.');
      await portal.bridge.refresh(p.id);
    } else {
      if (!id || !portal.queue.workers(p.id).some((w) => w.id === id && w.invitationId && !w.revoked))
        throw new Error('Choose a paired device ID.');
      if (options.set) portal.bridge.setRemoteApprovals(p.id, id, options.set === 'admin');
    }
    print({ role: portal.bridge.remoteApprovals(p.id, id) ? 'admin' : 'runner' });
  });
program.command('revoke <device>').action((id) => {
  if (!portal.queue.workers(current().id).some((w) => w.id === id && w.invitationId))
    throw new Error('Select a paired device.');
  portal.revokeDevice(id);
  print({ revoked: id });
});
program
  .command('worker')
  .description('Run approved checks in the foreground')
  .option('--once', 'claim at most one job')
  .option('--paired', 'connect to the paired coordinator')
  .option('--id <id>', 'local worker identity')
  .action(async (o) => {
    const client = o.paired
      ? pairedClient(portal)
      : portal.local(program.opts().project ? [current().id] : undefined, o.id);
    if (o.paired && o.once) await portal.bridge.refresh();
    const worker = portal.worker(client, { onError: (err) => console.error(err.message) });
    if (o.once) {
      const status = await worker.tick();
      if (!o.paired) client.projectIds.forEach((p) => portal.reconcile(p, 0));
      print({ workerId: client.workerId, completion: status });
      return;
    }
    const stop = signal();
    const loop = new AbortController();
    const presence = !o.paired ? new Presence(portal) : undefined;
    try {
      await presence?.start();
      print({ workerId: client.workerId });
      const settled = await Promise.allSettled([
        worker.run(AbortSignal.any([stop, loop.signal])).finally(() => loop.abort()),
        untilStopped(
          loop.signal,
          async () => {
            if (o.paired && portal.credentials()?.workerId !== client.workerId) {
              worker.interrupt();
              loop.abort();
              return;
            }
            await maintenance(portal).catch((err: Error) => console.error(err.message));
          },
          5000,
        ).finally(() => loop.abort()),
      ]);
      for (const result of settled) if (result.status === 'rejected') throw result.reason;
    } finally {
      loop.abort();
      await presence?.close();
    }
  });

function changeSnooze(device: string | undefined, until: WorkerSettings['snooze']) {
  if (!device) return print(setWorkerSettings(portal.state.db, { snooze: until }));
  if (until === null) portal.queue.resume(current().id, device);
  else portal.queue.snooze(current().id, device, until);
  print({ device, until });
}
program
  .command('snooze [duration]')
  .description('30m, 1h, plugged, or manual')
  .option('--device <id>')
  .action((duration = 'manual', o) => {
    if (!['30m', '1h', 'plugged', 'manual'].includes(duration))
      throw new Error('Choose 30m, 1h, plugged or manual.');
    changeSnooze(
      o.device,
      duration === '30m' ? Date.now() + 1800000 : duration === '1h' ? Date.now() + 3600000 : duration,
    );
  });
program
  .command('resume')
  .option('--device <id>')
  .action((o) => changeSnooze(o.device, null));
program
  .command('settings')
  .option('--tests <on|off>')
  .option('--cpu <units|auto>')
  .option('--memory <MiB|auto>')
  .option('--battery <percent|off>')
  .option('--max-seconds <seconds|auto>', 'device limit for a requested phase or overall budget')
  .action(async (o) => {
    const settings: Partial<WorkerSettings> = {};
    if (o.tests) {
      if (o.tests !== 'on' && o.tests !== 'off') throw new Error('Choose on or off.');
      settings.enabled = o.tests === 'on';
    }
    if (o.cpu) settings.cpu = o.cpu === 'auto' ? null : Number(o.cpu);
    if (o.memory) settings.memoryMb = o.memory === 'auto' ? null : Number(o.memory);
    if (o.maxSeconds) settings.maxSeconds = o.maxSeconds === 'auto' ? null : Number(o.maxSeconds);
    if (o.battery) settings.batteryCutoff = o.battery === 'off' ? null : Number(o.battery);
    const values = Object.keys(settings).length
      ? setWorkerSettings(portal.state.db, settings)
      : getWorkerSettings(portal.state.db);
    const runtime = portal.scriptRuntime();
    const { issue } = runtime;
    const environment = workerEnvironment(runtime, false, values.maxSeconds);
    print({
      settings: values,
      capacity: autoCapacity(sampleHost(), values),
      power: await detectPower(),
      environment,
      runtimeIssue: issue,
    });
  });

program
  .command('sessions')
  .option('--add <checkout>')
  .option('--name <label>')
  .option('--configuration <label>')
  .addOption(
    new Option(
      '--requests <mode>',
      'accept or decline remote preview requests for this paired project',
    ).choices(['on', 'off']),
  )
  .option('--prefer <session>')
  .option('--remove <session>', 'forget an alternate session without deleting files')
  .action((o) => {
    const p = current();
    if ([o.add, o.prefer, o.remove, o.requests].filter(Boolean).length > 1)
      throw new Error('Choose a single session action.');
    if (o.requests) portal.allowPreviewRequests(p.id, o.requests === 'on');
    if (o.add) portal.addSession(p.id, resolve(o.add), o.name, o.configuration);
    if (o.remove) portal.removeSession(p.id, o.remove);
    if (o.prefer) portal.preferSession(p.id, o.prefer);
    const selected = portal.selectedSession(p.id);
    print(
      portal.bridge.sessions(p.id).map((s) => ({
        ...s,
        selected: s.id === selected?.id,
        ...(!p.authority && { allowRemote: portal.state.get('remote-preview.' + p.id) === true }),
      })),
    );
  });
for (const propose of [false, true]) {
  program
    .command(propose ? 'preview-setup' : 'preview-check')
    .description(
      propose
        ? 'Suggest a local adapter for review without enabling code execution'
        : 'Inspect local preview readiness without running project code',
    )
    .option('--session <id>')
    .addOption(new Option('--adapter <adapter>').choices([...adapters]).makeOptionMandatory(propose))
    .action((o) => {
      const p = current();
      const issue = portal.scriptRuntime().issue;
      const setup = previewSetup(portal, p.id, o.session, issue);
      const info = propose
        ? configurePreview(portal, p.id, setup.sessionId, o.adapter, undefined, issue)
        : setup;
      const candidate = o.adapter ?? info.proposed ?? (info.active === 'web' ? info.suggested : info.active);
      const issueForCandidate =
        candidate === 'web'
          ? info.web
            ? undefined
            : 'Provide renderer/index.html or index.html on the coordinator.'
          : candidate !== info.native.adapter
            ? 'Select the detected native adapter.'
            : info.native.issue;
      print({
        ...info,
        candidate,
        issueForCandidate,
        // Repair missing dependencies before deciding whether approval is stale.
        requiresReview:
          candidate !== 'web' &&
          (info.active !== candidate || (!info.ready && !(info.persistent && info.native.issue))),
      });
    });
}
program
  .command('preview [platform]')
  .description('Ask the desktop companion to open or stop a preview')
  .option('--session <id>')
  .option('--device <id>')
  .option('--stop')
  .option('--native', 'request the locally approved native app on the destination')
  .addOption(new Option('--profile <profile>').choices(['default', 'sandbox']).default('default'))
  .action(async (platform: string | undefined, o) => {
    const p = current();
    let device = o.device ?? portal.state.hostId;
    if (device !== portal.state.hostId || (platform && platform !== hostEnvironment().platform)) {
      const eligible = (await liveWorkers(portal, p.id)).filter(
        (w) =>
          w.invitationId &&
          !w.revoked &&
          w.online &&
          w.capabilities?.desktop &&
          portal.state.get('source.' + w.invitationId) === true &&
          (!o.device || w.id === o.device) &&
          (!platform || w.capabilities.platform === platform),
      );
      if (eligible.length !== 1)
        throw new Error('Select one online desktop with source access using --device.');
      device = eligible[0].id;
    }
    const session = portal.selectedSession(p.id, o.session);
    if (!session)
      throw new Error('Select a current source with --session. Use sessions to list available sources.');
    const local = device === portal.state.hostId;
    const setup =
      local && !o.stop ? previewSetup(portal, p.id, session.id, portal.scriptRuntime().issue) : undefined;
    if (setup && !setup.ready) throw new Error(setup.problem);
    if (setup?.active === 'web' && o.native) throw new Error('Enable native preview on this device first.');
    const req = new Requests(portal.state).send({
      native: setup ? setup.active !== 'web' : !!o.native,
      projectId: p.id,
      device,
      sessionId: session.id,
      profile: o.profile,
      action: o.stop ? 'stop' : 'open',
    });
    print({
      requestId: req.id,
      expiresAt: req.expiresAt,
      status: 'pending',
      requires: 'Open Ziportal desktop companion',
    });
  });
program
  .command('preview-status <request>')
  .description('Check a preview request receipt')
  .action((id) => print({ requestId: id, status: new Requests(portal.state).status(current().id, id) }));
program
  .command('notices')
  .option('--deliver', 'deliver ready, opted-in follow-ups')
  .option('--id <id>', 'notice to update')
  .addOption(
    new Option('--mark <state>', 'record an observed delivery state').choices([
      'seen',
      'processed',
      'acknowledged',
    ]),
  )
  .action(async (o) => {
    const p = current().id;
    if (!!o.id !== !!o.mark || (o.mark && o.deliver))
      throw new Error('Use --id with --mark, separately from --deliver.');
    portal.reconcile(p, 0);
    if (o.mark && !portal.delivery.mark(p, o.id, o.mark, origin())) {
      throw new Error('Check the originating thread, notice ID and previous delivery state.');
    }
    if (o.deliver) await portal.delivery.flush(p, new Codex());
    print(portal.delivery.list(p));
  });
program.command('context').action(() => {
  const context = portal.policy.context(process.cwd());
  if (context) console.log(context);
});

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Request failed.');
  process.exitCode = 1;
} finally {
  portal!?.close();
}
