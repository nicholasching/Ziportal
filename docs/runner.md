# Trusted npm checks

The built-in fixtures run entirely inside the worker. A project script takes a separate path through the approved [policy](policy.md), a scoped worker assignment, an immutable snapshot and a disposable workspace. Enrollment alone grants no script access.

## Execution boundary

On the desktop, Electron renders the interface in a separate process. Background worker threads handle snapshot planning, downloads for assigned checks, workspace preparation and cleanup. The desktop keeps polling and renewing leases while the workers run. Tests, workers and the UI still share the device's CPU, memory and disk. Use **Settings → Capacity** to limit check resources on a busy machine.

The application authorizes the project, recipe revision and selected suite. The runner compares the exact approved script name and SHA-256 digest against the workspace's `package.json`. It refuses a checkout marker, project npm configuration, shrinkwrap override, pre-existing dependency tree or overlapping source and profile folders.

The child invokes a local Node executable and the installed npm CLI with separate arguments. The action is `npm --ignore-scripts run <approved-name>`. npm still executes the approved script body. Tests verify suppression of npm pre/post hooks and dependency lifecycle scripts. The runner exposes no arbitrary CLI command or shell-string argument.

The environment includes the tool search path, basic OS and display settings, a temporary home, profile and npm configuration, and `ZIPORTAL_PROFILE=sandbox`. Shell secrets, agent identity and the user's npm configuration are omitted. A project must actually respect the sandbox profile. A process under the signed-in user's account can still access files or the network using its own code. Run only trusted projects and dependencies.

Workers need Node and npm available to the companion process. The runner resolves the npm JavaScript entry point directly, including on Windows. This avoids invoking a command shim. If a GUI launch cannot find the developer toolchain, launch the companion from an environment with Node and npm available.

## Dependencies

For projects with dependencies, prepare a matching version 2 or 3 `package-lock.json`. The runner compares the declared dependency maps and validates the lock entries before calling `npm ci --ignore-scripts --prefer-offline` in scratch space. Registry archives require integrity pins and credential-free HTTPS sources. A local archive must be inside the workspace and match its integrity pin. Workspace links stay inside the staged source. Workspaces requiring external checkout links, arbitrary install hooks, ambient registry credentials or other package managers need a separately reviewed adapter.

Routine jobs can reuse a prepared tree when the caller supplies a private cache folder and project ID. The key partitions by project, package metadata, lockfile, platform, architecture and runtime. The following operations protect isolation.

1. Atomically move an available tree into the job's private profile. A concurrent job cannot take the same tree. A miss starts a fresh install.
2. Verify the digest of names, modes, relative links and file bytes before using the tree. Corrupt entries are discarded with the scratch profile.
3. Run against the job's own source and dependency directory. A failed or interrupted check never returns its tree to the cache.
4. Recompute the digest after success. Only an unchanged tree can be published back with an atomic rename. Keep at most two idle versions per project after normal cleanup.

A clean run bypasses both reads and writes to this cache. Workspace links disable tree reuse. The cache and scratch directory should share a volume. A different volume, an open file or a failed optional cache operation can increase future installation work. Offline snapshot activation has its own retained dependency mechanism and calls `prepare` only when needed.

## Failures and cancellation

Each npm phase has a 15-minute default timeout. An explicit interruption propagates the abort signal for lease reconciliation. On macOS the spawned process leads a private process group. Cancellation signals that group and escalates if needed. Windows uses the OS tree-termination command against the spawned PID. This cannot constrain a hostile process that detaches itself. Results include a short phase, status and exit code where available. Project stdout and stderr stay out of stored diagnostics and notification messages.

## Local validation

```sh
npm run build:core
node --test dist/test/runner.test.js
```

These tests create only temporary synthetic projects. They execute real npm scripts and install a local archive with no package download. They check configuration isolation, script and archive integrity, lifecycle suppression, dependency reuse, clean bypass, cache mutation, bounded diagnostics and interruption of a process with its own child. The process-tree tests exercise the current OS only. The macOS run does not establish Windows behavior.

## Pre-activation checks

An optional `smoke` field selects one approved, non-manual npm suite from the recipe. During sync the companion prepares the inactive staging directory, rechecks local trust, verifies required inputs and the exact script digest, then runs that check with an isolated profile and a 90-second timeout. A failure leaves the active copy in place. Staging success grants no verification evidence and never satisfies an outstanding release gate. The [Atlas policy](../examples/atlas-policy.json) opts in. Without a configured smoke check, activation still verifies source and prepared dependencies but makes no assertion that the application launches.
