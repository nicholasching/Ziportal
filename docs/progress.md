# Development status

Ziportal 0.1.23 is a local development build. The generic application, CLI and sample project work together. Packaging and hardware validation are separate. [The setup guide](../README.md) starts with a disposable project.

## Changes in 0.1.23

- Live Electron Vite previews keep their window open while rebuilding. A saved note or test that leaves the native build and package manifest unchanged no longer restarts the app.
- When a new native window is needed, Overview and quick controls show **Restarting…** until the replacement is visible.

## Changes in 0.1.22

- The tray counts issues and completions for the latest verification plan. Notifications fade without resizing the panel.
- Snapshots distinguishes a shared line of development from diverged branches, compares longer histories through merges and spells out upstream commit counts.
- Policy upgrades retire obsolete queued checks and preserve attempts and results. Activity shows the superseding version and offers a fresh plan on the coordinator.
- Plan inspection reports overlapping queued and running checks. Agents can [preview and cancel waiting checks](queue.md#policy-changes-and-cancellation) by job, plan or project. Starting a new run never cancels another run.

## Changes in 0.1.21

- [Persistent preview trust](preview-host.md#persistent-preview-trust) lets each device remember an approved native checkout across launch file edits. Existing approvals stay pinned until the owner opts in.
- Paired previews still check launch compatibility, profile identity, tool versions, project trust and remote permissions.

## Changes in 0.1.20

- Test rules groups proposed suite commands in expandable rows. Access changes and missing commands remain visible.
- Overview pairs running checks with a recent outcome and a waiting candidate. Duration bars use the same visible width as completed progress lines.
- Supported Windows 11 workers can use MXC for restricted scripts. A Windows 11 Home x64 test completed isolated npm preparation, execution and cleanup with private sentinel files protected. Electron could not create its sandbox desktop in that process container.
- [Native preview isolation on Windows](preview-host.md#windows-sandbox) uses a separate Windows Sandbox VM. In a simulation on Windows, the guest controller opened two revisions of a sample app and kept the same disposable profile across the update. The VM boundary remains experimental. Run `node scripts/check-windows-isolation.mjs` on a Windows Sandbox host to verify an actual isolated desktop. An unsupported device hides the option and refuses a saved requirement.

## Changes in 0.1.19

- Test rules opens each proposed revision in **Changes**. Switch to **Full plan** for every example and the complete recipe. A failed expectation remains visible even when its selected checks and level are unchanged.

## Changes in 0.1.18

- Native setup shows the Default profile directly. The acknowledgment appears in that section only when an existing data folder is selected.
- Devices offer Sandbox OS isolation only when available. If support becomes unavailable, existing requirements stay in effect until explicitly removed.
- Native previews recheck visibility during startup when Electron misses a window event.

## Changes in 0.1.17

- Native previews start Electron with normal Windows visibility and wait for a loaded, visible window on a display. Reopening a preview targets a window the app actually showed. Overview and the tray distinguish starting, running and stopping.
- Preview setup has a wider layout, keeps actions in view on smaller screens and discards unsaved changes when you click outside.

## Changes in 0.1.16

- [Execution policies](policy.md#preparation-and-time-limits) can require tools, runtimes, an interactive desktop and device resources. Reviewed npm commands support ordered preparation and cleanup in fresh workspaces. Phase budgets, an overall deadline and a local ceiling keep long checks independent of lease duration.
- [Live source](preview-host.md#share-live-source) pairs a coordinator Vite server with a temporary native workspace on the target. The destination keeps its dependencies and can reserve an existing Electron profile for local Default starts. Sandbox has separate browser safeguards and optional [OS restrictions](preview-host.md#sandbox-controls).
- The compact tray opens setup in place of an unavailable Start button. Completion cards animate out. The main preview card keeps setup information out of the normal control rows.

A separate Mac worker completed a 905-second execution on its first attempt under a 1,000-second execution budget. The test observed 45 lease extensions and a verified plan. The full Mac run passed 258 tests with native compilation enabled, then the restart, preview, desktop, pairing and sample application checks. The packaged Mac app and Windows companion each passed a paired Electron Vite fixture. On the physical link, the Mac ran a restricted Vite server. Windows used a disposable profile with standard native permissions. See [package validation](packaging.md) and [hardware checks](hardware-checks.md#check-live-electron-vite-across-two-devices).

## Changes in 0.1.15

- [Verification levels](policy.md#verification-levels) support project-specific minimums and Release-only suites. The coordinator can inspect the plan and see why a rule raised its level before starting checks.
- [Native preview setup](preview-host.md) supports Electron and Electron Vite. Agents can inspect prerequisites and suggest an adapter. Each destination reviews its local checkout and decides separately whether to accept remote launches.
- The desktop moves snapshot planning and check preparation into background workers. Overview prioritizes running checks and recent changes. Activity graphs the selected plan within the latest 200 jobs and loads attempts in batches. Long test mappings wrap into columns or stack on narrow screens.
- The [menu bar and system tray](queue.md#pending-checks-on-this-device) show local activity across projects separately from queued work.

## Changes in 0.1.14

The desktop shows [local queue counts and wait reasons](queue.md#pending-checks-on-this-device). [Runner and Admin roles](policy.md#device-roles) let a project owner delegate revision approval to specific source-enabled companions. An Admin’s approval includes trust on the coordinator. The approving device still needs its own local trust.

## Changes in 0.1.13

**Overview** and the quick panel show a [review card](design-references.md#review-surfaces) when a project needs local trust. The live Activity chart moves the check bars and connectors together. Snapshots draws the branches from their shared origin and reveals the commit dots as it goes. Both graphs respect the system's reduced motion setting.

## Changes in 0.1.12

**Settings → This device → Device name** lets you rename a coordinator or companion. Connected devices refresh the label in Devices, Snapshots and the preview picker without changing the selected target. The desktop remembers the name across restarts and reconnects.

## Changes in 0.1.11

**Snapshots** gives each device the full row and places one [checkout comparison](storage.md#compare-checkouts-and-snapshots) below the list. When two devices have different commits, each line shows its distance from the other. Matching devices share one **Same commit** label. Each row still shows local edits and upstream status.

## Changes in 0.1.10

The coordinator can propose narrowly scoped [source exceptions](storage.md#source-allowlist) from the active recipe or an existing proposal. Capture and transfer validate exact reviewed bytes. **Snapshots** compares linked checkouts in one shared graph. The [Codex guide](codex.md) covers proactive maintenance, installation, updates and project setup.

## Changes in 0.1.9

**Link checkout** uses Git's portable null path for global configuration and hooks. Git for Windows rejected the Windows device path before reading status. The picker now distinguishes missing repositories, unsupported filters and Git read failures without displaying raw diagnostics.

The Windows Codex installer now generates a startup command that works in Command Prompt and PowerShell. Tests exercise the registered command in a temporary Codex home with spaces in its path.

## Changes in 0.1.8

**Source and snapshots** puts sync status on the branch line and shows a shared repository once. Hover over **In sync** to see the upstream branch. The branch diagram still appears when commits differ.

## Changes in 0.1.7

Devices shows **Connected to network** only when the selected project has a live connection. The coordinator controls share one button height. On Overview the Devices link changes color and moves its chevron on hover. The connection label stays in place.

## Changes in 0.1.6

Temporary notifications appear in the upper-right corner of the manager and below the project selector in the compact panel. They remain dismissible. Destructive actions still require a centered confirmation.

## Changes in 0.1.5

**Settings → Latest checks** saves a device-wide choice of a consistent status line or a hybrid of status, retry and timing symbols. The bars meet the baseline of the elapsed time. Expandable sections in Test rules use the same chevron as the pickers. The desktop checks verify both preferences, a renderer reload and the chart baseline.

## Changes in 0.1.4

Devices draws a single connection diagram from the local computer to its peers. Hovering over a check explains its stages, retry or elapsed times. The paired desktop test keeps the selected destination in view while the companion exits, its heartbeat expires and it reconnects. It checks the label visible on the closed menu as well as the action button. A missing or replaced managed folder now reports a recovery warning without blocking preview cleanup.

## Changes in 0.1.3

The paired desktops exchange current preview, checkout and snapshot status. The preview button follows the selected device, source and profile, including windows opened or closed on the destination. A companion shows its coordinator in Devices. A replacement pairing hides the revoked entry with the same name immediately. Other revoked entries leave the list after one hour. Offline pairings and historical results remain available.

**Snapshots → Source and snapshots** shows Git status for linked checkouts, a GitHub link for a recognized local remote, and the installed snapshot on each reporting device. The two-companion test uses a temporary repository with divergent tracking refs and confirms that a second device receives the same counts without a network fetch.

The manager and tray use themed dropdowns. Shortcut keys for screenshots no longer trigger keyboard navigation outlines. The desktop checks exercise rapid result changes, keyboard controls, reduced motion and a pending check that finishes after a companion trusts its recipe.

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
| 2 · Devices | The installed Windows x64 desktop paired with a Mac over Tailscale. Two targeted fixtures stayed queued during snooze and a sharing outage respectively. Each completed once after resume. Earlier fixture tests covered coordinator restart and revoking an active lease. Loopback tests cover battery policy, pressure, shared budgets and lost replies. | Verify real sleep, Wi-Fi changes, unplugging and battery cutoff on hardware. |
| 3 · Projects and policy | Two isolated project registrations, exact script pins, approval, target-specific evidence, simultaneous fallback reservations, renamed paths, persistent review, repaired policies and fresh release attempts passed automated tests. | The owner must review a real project's required scripts, target matrix, examples and exclusions. |
| 4 · Optional delivery | A physical-worker fixture returned to one disposable idle chat through the native queue. Its idle status was verified separately. A repeat flush caused no second message. Automated tests exercise origin isolation, grouping, consumption, ambiguity, busy status, staleness and hook scope. A native proxy also read synthetic status from a private test socket. | A connected app-server control socket is needed for automatic idle detection. A long idle period, app restart and live busy or unloaded chat were not tested on a real account. |
| 5 · Preview | A Mac opened and stopped two web sandbox previews on the installed Windows desktop. The second checkout received a live JavaScript edit. A separate native Electron Vite project on Windows received live renderer and preload edits from the Mac and closed on grant withdrawal. | Web mode serves coordinator edits without a project preload. Native previews default to a local checkout. Live source and reuse of an existing profile are separate opt-ins. Verify storage paths and app-specific behavior for each project. |
| 6 · Managed copies | The Windows companion synced all ten Atlas files from a verified Mac publication. With sharing stopped, all four tests passed and the local server returned byte-identical assets. Sync refused to replace a running copy. Automated tests cover incremental transfer, dependency checks, interrupted swaps, locked files, edit detection and rollback. | Exercise interrupted activation and rollback on the installed Windows build. Other applications need a running marker or equivalent adapter for active-use protection. See [measurements](measurements.md) for write-accounting limits. |
| 7 · Desktop | Checked the Mac development and packaged apps with disposable data, including light and dark appearances, keyboard input, long names, enlarged content, pairing, review, sync, results and device removal. Verified per-user installation, duplicate-window handling and an in-place upgrade to 0.1.9 on a physical Windows x64 laptop. The paired desktops reconnected after restart and showed the same verified snapshot. | Windows tray and DPI review, uninstall, physical accessibility checks and distribution signing remain open. The native folder picker is substituted in automation. |
| 8 · Project integration | The public project includes a notebook example. Keep project bindings, migrations, credentials and private acceptance records outside the public repository. | Validate each project's target matrix, mandatory gates, native preview data paths, single-writer behavior, rollback, battery and measured overhead with disposable data first. |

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
