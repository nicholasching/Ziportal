# Trusted npm checks

The built-in fixtures run entirely inside the worker. A project script takes a separate path through the approved [policy](policy.md), a scoped worker assignment, an immutable snapshot and a disposable workspace. Enrollment alone grants no script access.

## Execution boundary

On the desktop, Electron renders the interface in a separate process. Background worker threads handle snapshot planning, downloads for assigned checks, workspace preparation and cleanup. The desktop keeps polling and renewing leases while the workers run. Tests, workers and the UI still share the device's CPU, memory and disk. Use **Settings → Capacity** to limit check resources on a busy machine.

The application authorizes the project, recipe revision and selected suite. Before starting npm, the runner compares every approved script name and SHA-256 digest against the workspace's `package.json`. This includes preparation and cleanup. It checks mandatory inputs and refuses a checkout marker, project npm configuration, shrinkwrap override, pre-existing dependency tree or overlapping source and profile folders.

The child invokes a local Node executable and the installed npm CLI with separate arguments. The action is `npm --ignore-scripts run <approved-name>`. npm still executes the approved script body. Tests verify suppression of npm pre/post hooks and dependency lifecycle scripts. The runner exposes no arbitrary CLI command or shell-string argument.

The environment includes the tool search path, basic OS and display settings, a temporary home, profile and npm configuration, and `ZIPORTAL_PROFILE=sandbox`. Shell secrets, agent identity and the user's npm configuration are omitted. A project must actually respect the profile. By default, a process under the signed-in user's account can still access files or the network using its own code. Run only trusted projects and dependencies.

Workers need Node and npm available to the companion process. The runner resolves the npm JavaScript entry point directly, including on Windows. This avoids invoking a command shim. If a GUI launch cannot find the developer toolchain, launch the companion from an environment with Node and npm available.

## Execution phases

Use the [suite example](policy.md#preparation-and-time-limits) to request preparation, cleanup or a longer run. These fields are optional. Review the effective limits and script bodies under **Test rules**. After activation, inspect **Preview plan** and check [worker capabilities](queue.md#matching-preparation-requirements).

| Phase | Default seconds | What runs |
| --- | ---: | --- |
| `installation` | 900 | Install locked dependencies or verify a reusable tree when eligible. Skipped when dependencies are unnecessary. |
| `preparation` | 900 | Run the ordered npm scripts in `preparation.steps`, if any. |
| `execution` | 900 | Run the suite's pinned script. |
| `cleanup` | 60 | Run the ordered npm scripts in `preparation.cleanup`, if any. |

Each phase shares its budget across all its work. Two compilation steps with a 900-second preparation limit share 15 minutes. Set `timeouts.execution` to `2700` for a 45-minute test. An optional `timeouts.overall` limits the whole runner invocation, including cleanup. It starts after the worker has obtained the snapshot and workspace. The earlier of the phase and overall deadlines applies. Each value must be a whole number from 1 through 86,400 seconds.

Preparation is a good place to build a native dependency for the exact runtime that will load it. If one test runs in Node and another in Electron, use separate suites with reviewed scripts that build for and verify each runtime. A matching Node application binary interface (ABI) alone cannot establish Electron compatibility. Declare required source assets under `requires`. The runner rechecks permission, package metadata and the applicable lockfile before each script. Prepare generated output in scratch space and leave these manifests unchanged.

## Restricted execution

A disposable workspace keeps ordinary project changes separate. **It does not enforce file or network restrictions.** Suites can request `isolation` on macOS with `sandbox-exec` or on supported Windows 11 devices with Microsoft MXC ProcessContainer. Linux workers cannot satisfy this request. An unsupported worker cannot take the job. A failed check at launch stops execution without relaxing the policy.

- `filesystem: "restricted"` limits npm and its descendants to writes in the staged workspace and temporary profile, plus normal use of the null device. The policy permits file metadata reads and access to selected system paths, Node and npm. Tools or SDKs outside those paths can fail even when present on the worker.
- `installation: "offline"` blocks network access during dependency installation. Use local verified archives for dependencies in this mode. `"online"` permits outbound TCP and name resolution during installation. It does not restrict access to a specific registry.
- `runtime: "offline"` blocks network access for preparation, execution and cleanup. `"loopback"` allows TCP connections to local services and local TCP listeners. Other local services can be reachable. Review scripts before granting this access.

On Windows, Ziportal verifies the bundled launcher and uses a disposable nested Node process to check allowed writes, denied writes and a private synthetic file. It sends the launcher an explicit environment and file grants for each phase. Network access is denied by default. Offline allows communication between processes inside the same container. Loopback also permits local services on the host. Online installation permits outbound network access and should be reserved for reviewed dependencies. Windows can grant additional access to shared system files through existing application-package permissions. See Microsoft's [version table](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/os-version-support.md), [file access baseline](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/filesystem.md), [network rules](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/networking.md) and [required Windows diagnostics](https://github.com/microsoft/mxc#telemetry).

**Graphical tests need their own validation.** Chromium can fail to create its separate sandbox desktop in a Windows process container. Do not disable Chromium protections or remove required isolation to make a suite pass. Verify the actual toolchain on a disposable sample before targeting a graphical suite to an isolated Windows worker.

These controls apply to this suite. Check the [preview settings](preview-host.md) separately. A capability report confirms a local probe. It cannot guarantee that a project, desktop framework or toolchain works under these restrictions.

## Dependencies

For projects with dependencies, prepare a matching version 2 or 3 `package-lock.json`. The runner compares the declared dependency maps and validates the lock entries before calling `npm ci --ignore-scripts --prefer-offline` in scratch space. Registry archives require integrity pins and credential-free HTTPS sources. A local archive must be inside the workspace and match its integrity pin. Workspace links stay inside the staged source. Workspaces requiring external checkout links, arbitrary install hooks, ambient registry credentials or other package managers need a separately reviewed adapter.

Routine jobs can reuse a prepared tree when the caller supplies a private cache folder and project ID. **Suites with preparation or isolation always bypass tree reuse.** A generated native binary stays in its own workspace. For eligible jobs, the key partitions by project, package metadata, lockfile, platform, architecture and runtime. The following operations protect isolation.

1. Atomically move an available tree into the job's private profile. A concurrent job cannot take the same tree. A miss starts a fresh install.
2. Verify the digest of names, modes, relative links and file bytes before using the tree. Corrupt entries are discarded with the scratch profile.
3. Run against the job's own source and dependency directory. A failed or interrupted check never returns its tree to the cache.
4. Recompute the digest after success. Only an unchanged tree can be published back with an atomic rename. Keep at most two idle versions per project after normal cleanup.

A clean run bypasses both reads and writes to this cache. Workspace links disable tree reuse. The cache and scratch directory should share a volume. A different volume, an open file or a failed optional cache operation can increase future installation work. Offline snapshot activation has its own retained dependency mechanism and calls `prepare` only when needed.

## Failures and cancellation

The first failed command stops its phase. A failed installation or preparation skips execution. Cleanup can still run after a failure if access and time remain, so write it to handle partial setup. A cleanup failure also fails the check. Treat cleanup as best effort after a timeout. Cancellation, loss of trust or an exhausted overall budget can prevent it. The worker disposes of the scratch workspace separately.

An explicit interruption propagates the abort signal for lease reconciliation. On macOS the spawned process leads a private process group. Cancellation signals that group and escalates if needed. Windows uses the OS tree-termination command against the spawned PID. This cannot constrain a hostile process that detaches itself. Phase failures include elapsed time, the limit and the reason or exit code where available. Project stdout and stderr stay out of stored diagnostics and notification messages.

## Local validation

```sh
npm run build:core
node --test dist/test/runner.test.js dist/test/runner-phases.test.js
```

These tests create only temporary synthetic projects. They execute real npm scripts and install a local archive with no package download. They check configuration isolation, script and archive integrity, lifecycle suppression, dependency reuse, clean bypass, cache mutation, bounded diagnostics and interruption of a process with its own child. The process-tree tests exercise the current OS only. The macOS run does not establish Windows behavior.

The phase tests use an accelerated clock for the extended budget case and a short real overall deadline for interruption. To include the optional compiled add-on trial on macOS or Linux, run `ZIPORTAL_TEST_NATIVE_PHASES=1 node --test dist/test/runner-phases.test.js` with a graphical session, a C compiler, Node headers and the project's installed Electron. The trial builds separate Node-API fixtures with runtime markers and checks them in Node and a hidden Electron window. A project's own binary compatibility still needs verification.

For the wall-clock check, build the CLI and run the following in a disposable test environment. The script creates a temporary project and uses a real worker for just over 15 minutes. The compiled dependency check requires a standalone Node with headers, a C compiler and the installed development Electron on macOS or Linux.

    npm run build:core
    node scripts/check-long-worker.mjs
    ZIPORTAL_TEST_NATIVE_PHASES=1 node --test dist/test/runner-phases.test.js

## Pre-activation checks

An optional `smoke` field selects one approved, non-manual npm suite from the recipe. During sync the companion prepares the inactive staging directory, rechecks local trust, verifies required inputs and the exact script digest, then runs that check with an isolated profile and a 90-second timeout. A failure leaves the active copy in place. Staging success grants no verification evidence and never satisfies an outstanding release gate. The [Atlas policy](../examples/atlas-policy.json) opts in. Without a configured smoke check, activation still verifies source and prepared dependencies but makes no assertion that the application launches.
