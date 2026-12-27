# Development status

Ziportal 0.1.2 is a local development build. The generic application, CLI and sample project work together. Packaging and hardware validation are separate. [The setup guide](../README.md) starts with a disposable project.

## Changes in 0.1.2

Opening Ziportal again can recover a missing management window or quick panel. Quit drains pending operations and releases the single-instance lock after cleanup. A launch request from a second process during shutdown schedules one fresh launch. The desktop lifecycle test destroys windows, repeats open requests, uses the real Quit control and starts a fresh process with the same temporary profile.

## Changes in 0.1.1

The desktop and CLI can stop tracking a project without deleting its files. Tests cover removal, cancellation, re-enrollment, hook scope, a delayed catalog reply, preserved snapshot ownership and continued work on a second project. The desktop checks measure both sides of the activity inset and the settings grid, exercise keyboard disclosure and copy feedback, and verify the example folder survives removal and re-enrollment.

## Architecture

- TypeScript keeps the target, snapshot, policy and protocol types shared across the service and clients. Node's SQLite binding provides transactions and crash recovery without a native database add-on. One coordinator owns each enrolled project. A device can also work locally and pull assignments from a paired coordinator.
- The queue, policy engine and storage modules operate independently of the GUI and Codex. The application layer composes them and stores private device settings. The versioned protocol carries selected operations. A worker never accepts an arbitrary command from the network.
- SQLite uses WAL with full synchronous commits for durable transitions. Worker heartbeats stay in memory. A companion restarted on the same database can reconcile an unsent outcome. A stale attempt cannot replace an accepted one. Automatic test concurrency uses explicit resource costs and machine-local headroom.
- The desktop uses Electron for native tray and menu bar integration, file pickers, notifications and a local preview shell. The React manager and quick panel invoke the same application operations as the CLI through a narrow preload bridge. Web previews use separate sandboxed renderers without that bridge. A private Vite host supplies the eligible renderer files and hot updates.
- Source manifests use SHA-256 content identities. The offline store applies a checked directory swap on one filesystem, keeps a rollback version and a warm staging copy, and journals interruptions. Preview profiles and local application data stay outside that swap.

## Milestones and evidence

| Area | Observed behavior | Remaining validation |
| --- | --- | --- |
| 1 · Durable queue | The CLI submitted an offline job, restarted the coordinator on its SQLite file and completed after resume. Process races, stale leases, duplicate completion, isolation, failure and bounded retry tests passed. | Keep checks retry-safe. A lease can expire after a worker has begun executing. |
| 2 · Devices | The installed Windows x64 desktop paired with a Mac over Tailscale. Two targeted fixtures stayed queued during snooze and a sharing outage respectively. Each completed once after resume. Earlier fixture tests covered coordinator restart and revoking an active lease. Loopback tests cover battery policy, pressure, shared budgets and lost replies. | Verify Windows app restart, real sleep, Wi-Fi changes, unplugging and battery cutoff on hardware. |
| 3 · Projects and policy | Two isolated project registrations, exact script pins, approval, target-specific evidence, simultaneous fallback reservations, renamed paths, persistent review, repaired policies and fresh release attempts passed automated tests. | The owner must review a real project's required scripts, target matrix, examples and exclusions. |
| 4 · Optional delivery | A physical-worker fixture returned to one disposable idle chat through the native queue. Its idle status was verified separately. A repeat flush caused no second message. Automated tests exercise origin isolation, grouping, consumption, ambiguity, busy status, staleness and hook scope. A native proxy also read synthetic status from a private test socket. | A connected app-server control socket is needed for automatic idle detection. A long idle period, app restart and live busy or unloaded chat were not tested on a real account. |
| 5 · Preview | A Mac opened and stopped two sandbox previews on the installed Windows desktop. Search and editing worked. The second checkout started with clean notes and received a live JavaScript edit without a manual reload. Automated tests cover CSS updates, shared listeners, single-writer protection, denied requests, revocation and restart. | The generic renderer has no privileged project preload. Applications that need one require a separate reviewed adapter. |
| 6 · Managed copies | The Windows companion synced all ten Atlas files from a verified Mac publication. With sharing stopped, all four tests passed and the local server returned byte-identical assets. Sync refused to replace a running copy. Automated tests cover incremental transfer, dependency checks, interrupted swaps, locked files, edit detection and rollback. | Exercise interrupted activation and rollback on the installed Windows build. Other applications need a running marker or equivalent adapter for active-use protection. See [measurements](measurements.md) for write-accounting limits. |
| 7 · Desktop | Checked the Mac development and packaged apps with disposable data, including light and dark appearances, keyboard input, long names, enlarged content, pairing, review, sync, results and device removal. Verified the 0.1.2 per-user installation, launch and duplicate-window handling on a physical Windows x64 laptop. | Windows tray and DPI review, uninstall, physical accessibility checks and distribution signing remain open. The native folder picker is substituted in automation. |
| 8 · First private adapter | Deferred. The public project contains a generic notebook example and no private project bindings, migrations or credentials. | Begin only after the separate Git handoff and owner confirmation. Start with disposable profiles, then validate platform gates, single-writer behavior, rollback, battery and measured overhead. |

## Reproduce the local checks

Use a clean checkout. The development machine used standard Node 26.15.1 and 24.24.0 on macOS arm64. The application itself includes Electron's runtime. Approved npm scripts use external Node and npm.

```sh
npm ci
npm run format:check
npm run check
npm run test:all
npm run measure:storage
npm run measure:history
npm audit
```

The full command runs the Node tests, the restart demonstration, the preview shell check, Atlas interactions, desktop lifecycle, appearance and accessibility checks, and the two-companion workflow. The standard Node 24 and Node 26 runs both passed the Node suite. The optional `npm run test:codex-proxy` additionally requires a compatible local CLI on macOS. It uses a synthetic control socket. Normal automated tests use no real Codex sessions or physical remote workers.

See [packaging](packaging.md) to build and verify local archives. See [the hardware checklist](hardware-checks.md) before relying on a new device. Keep screenshots, local logs, invitations, host IDs, addresses, device names and delivery receipts outside the repository. Documentation images use synthetic examples.
