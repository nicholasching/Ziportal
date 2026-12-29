# Ziportal

Ziportal queues development checks for your own machines, opens a live preview on a chosen desktop and keeps an optional source copy usable offline. A Mac or PC can coordinate work and run checks at the same time. The CLI, menu bar and system tray share the same local state.

**Development preview · 0.1.23** · [What has been tested](docs/progress.md) · [Desktop builds](docs/packaging.md) · [Try the sample project](examples/README.md)

[Set up Codex](#set-up-codex) · [Copy the project prompt](#one-time-project-prompt) · [Choose a verification level](#choose-a-verification-level) · [Set up live preview](#set-up-live-preview) · [Maintain tests and previews](#everyday-development)

![Ziportal in dark mode with synthetic waiting, failed, retried and passing checks](docs/images/manager-dark.png)

## Start locally

Use Node.js 24.13 or newer with npm and Git. The checked-in toolchain selection is Node 26. The desktop checks require a graphical session. From the repository root run

```sh
npm ci
npm run build
npm start
```

Closing the manager leaves Ziportal in the menu bar or notification area. Click its icon for quick controls, or right-click to open the manager or quit. Use `npm start -- --tray` to start with the manager hidden. Network sharing starts only after explicit setup.

The [tray count](docs/queue.md#pending-checks-on-this-device) covers pending checks that match this device across all projects. Hover or open the tray to see what is holding up an idle worker, including the memory a check needs and how much Ziportal can use.

**Try it without connecting another machine.** On first launch select **Create Atlas example**. Choose a parent folder outside your checkouts. Ziportal creates a new Atlas notebook project and leaves existing folders alone.

1. On **Overview**, select **Sandbox** and **Start preview**. Edit a note. Close the preview, then reopen a sandbox to see the isolated data reset.
2. **Run checks** initially dispatches a built-in connection check. This proves the queue works. To test the application, open **Test rules**, choose the `test` script and optionally select the check before sync. Choose **Review proposal**, verify that the command is `node --test`, compare the proposed changes, approve the revision and trust it on this device.
3. Run checks again. Open **Activity** to inspect the snapshot, elapsed time, device and individual attempts. A check with no matching worker stays pending.
4. After verification, open **Snapshots** to name and publish the checked snapshot. Link a new or empty **Local snapshot folder** outside any Git checkout, then **Sync verified**. Run `npm run dev` there without a coordinator. Atlas uses local browser storage, so use disposable notes.

For your own project, use **Add project** and select the actual checkout. Review [what gets captured](docs/storage.md) and [what can execute](docs/runner.md) first.

**Overview → Latest checks** keeps running checks, the latest result from the current work and a waiting check in view together. The coordinator estimates which waiting check can run next from queue order and available devices. Expanding a card holds its position while the queue moves. **Activity** keeps the submission order and graphs the selected plan across devices. Scroll within a long graph to see more checks. The history covers the latest 200 jobs.

In **Settings → Latest checks**, choose **Status line** for four stages on every check, or **Hybrid** to include elapsed-time bars and retry branches. This choice applies to all projects on the current device. Hover over a symbol to see [what it means](docs/design-references.md#reading-the-cards).

Open the menu bar or system tray pop-up to see whether [this device is running checks](docs/queue.md#pending-checks-on-this-device), how many are pending and what might be holding them up.

**Replacing a run.** Inspect a plan to see overlapping queued and running checks. Starting a newer plan leaves the earlier one intact. On the coordinator, expand a waiting check in **Activity** to cancel it. Approving a newer policy automatically marks obsolete waiting checks **Retired** with the replacement revision. Select **Replan** to review a fresh check of the current checkout. [Queue behavior and cancellation scopes](docs/queue.md#policy-changes-and-cancellation)

## Choose a verification level

On the coordinator, open the menu beside **Run checks** on **Overview** or **Activity**. Select a level and choose **Preview plan** to inspect the effective level, reasons, suites and targets before dispatch. Previewing captures a local snapshot. Choose **Run checks** to queue the work.

| Level | What the planner selects |
| --- | --- |
| Routine | Checks affected by changes since compatible passes, plus required checks. |
| Stage | Fresh runs of all ordinary automatic suites by default. A project can limit Stage to affected and required checks. |
| Full | Fresh runs of all ordinary automatic suites. |
| Release | Fresh runs of all automatic suites, including any reserved for Release. Request it explicitly. |

For example, a project might run unit tests for a small edit, raise API changes to Stage for integration tests and raise shared storage changes to Full. The strongest matching minimum wins. Missing baselines, configuration changes and fallback rules can select more checks at the same level. Always review the actual plan. Release verifies a snapshot and leaves publishing to your normal workflow.

Upgrading leaves existing recipes intact. Use the [project prompt](#one-time-project-prompt) to design levels for a new project or [review a proposed change](docs/policy.md#verification-levels) for an existing one.

![Preview of a Routine plan raised to Full by the project's storage rule](docs/images/verification-promotion.png)

## Prepare native and long-running checks

For a suite that needs a compiled dependency or generated files, [pin the preparation and cleanup scripts](docs/policy.md#preparation-and-time-limits) alongside its test. Declare the runtime, architecture, tools and desktop it needs. Ziportal keeps npm lifecycle hooks off and runs the reviewed steps in a disposable workspace. A native module may need separate builds for Node and Electron.

Installation, preparation and execution each default to 900 seconds. Cleanup defaults to 60 seconds. A suite can request [longer phases or an overall deadline](docs/runner.md#execution-phases). A device can set a [maximum check budget](docs/queue.md#device-time-limits). Review commands and budgets in **Test rules**. Check **Preview plan** for missing prerequisites before dispatch. A job without a matching worker stays pending.

By default, project code has the signed-in user's file and network access. If you need [enforced restrictions](docs/runner.md#restricted-execution), request them explicitly for the suite and check that a worker supports them. A disposable profile alone leaves those permissions in place.

## Set up live preview

For a self-contained web renderer, the coordinator serves the selected source to a sandboxed window. For an Electron app that needs its main process and preload, use a native preview. **Native code normally runs with your operating system permissions.** Sandbox gives the app a disposable profile. For enforced restrictions, review [Sandbox controls](docs/preview-host.md#sandbox-controls). Only supported devices offer this setting. A saved requirement still blocks Sandbox if support is lost.

**Windows has two separate requirements.** Eligible Windows 11 builds can run isolated npm checks through Microsoft MXC. Native Electron previews with OS isolation need [Windows Sandbox](docs/preview-host.md#windows-sandbox) and its command-line tool. Windows Home can support the checks while native preview isolation stays unavailable. Default and ordinary disposable Sandbox previews keep their existing behavior.

1. On the device that will run the app, select **Overview → Live preview → This device**. Choose the source session and open **Set up**, **Manage** or **Review setup**. You can also ask [Codex to prepare a recommendation](docs/preview-host.md#prepare-a-preview-with-codex).
2. Review the checkout, adapter and prerequisites. Electron needs an existing main entry. Electron Vite supports the standard Electron Vite 4 and Vite 7 layout. Both use the project's installed Electron and dependencies. Enable native execution here only after reviewing the local code. Test trust is separate.
3. Choose **Sandbox** and **Start preview**. Ziportal waits for a visible app window on the destination before confirming a native launch. Native previews normally run the destination's checkout. **Default** keeps separate preview data unless you [choose an existing Electron profile](docs/preview-host.md#choose-a-profile) on that device.

### Keep a preview trusted during development

**Trust future launch changes** is selected when you first enable a native preview. Approve once on each device. Future edits to `package.json`, dependencies, lockfiles, entry points and build configuration can run under that approval, including with an existing Default profile. Use this only for a checkout and source you trust.

For an existing setup, stop its preview, select **This device → Manage**, turn on **Trust future launch changes** and save on each participating device. Earlier approvals keep their original limits until you opt in. Clear the box and save to resume file-by-file launch checks, or save **Web** to withdraw native access. Test rules and remote start permissions stay separate. [Read about compatibility and revocation](docs/preview-host.md#persistent-preview-trust).

### Edit on a Mac and preview on Windows

With Electron Vite, you can [share live source](docs/preview-host.md#share-live-source) from the coordinator. Pair with source access, trust the project on both devices and link the Windows checkout. Review the main session on both desktops. Enable **Share live source with paired devices** on the Mac and **Run live source from the coordinator** on Windows. These choices are optional and remain off after an upgrade from 0.1.15.

All paired devices with source access to the project can then request the eligible source tree, including uncommitted edits. Review what you share first. Start **Sandbox** on Windows or [allow remote requests](docs/preview-host.md#remote-control) to start it from the Mac. Keep **Limit remote controls to Sandbox** enabled for local-only Default starts. Selecting an existing profile enforces this automatically. Look for **Live source** on Windows. While connected, it follows the selected Mac checkout on disk. Saving an eligible tracked edit is enough, even before a commit or push. Edits in another worktree only appear after they reach that checkout or you select that worktree. New untracked files require a separate opt-in. Renderer edits update live. Unrelated notes and tests keep the preview window open. Save your work before changing the native build or `package.json`. Ziportal shows **Restarting…** while it replaces the app window.

## Compare devices

To change [how a computer appears to peers](docs/queue.md#device-names), open **Settings → This device → Device name** on that computer. Enter a name and press Enter or choose **Save name**. Ziportal uses it across projects. Online peers refresh automatically. Offline peers update when they reconnect. The local row still says **This device**. Renaming keeps your pairing, test targets and operating system name intact.

On **Overview**, choose a source, profile and destination. The preview button changes to **Stop preview** when the chosen window is running, including after a manual launch on the other computer. Remote control requires two updated desktops, source access, trust and permission on the receiving device.

Open **Snapshots → Source and snapshots** to see each device's branch, local edits and tracking status. When at least two connected devices report linked commits, one graph below the list shows whether they share a commit, follow the same history or have diverged. Each device row separately shows its position relative to its locally known upstream. Click the GitHub name on a local checkout to open its repository. The [device status guide](docs/storage.md#compare-checkouts-and-snapshots) explains how to link an existing checkout and read the graph.

![Two Atlas devices on divergent commits, each in sync with its own tracking branch](docs/images/paired-snapshots.png)

## Review a proposed revision

Open **Test rules**. Each proposal starts on **Changes**, showing changes to checks, verification levels and the source allowlist. Failed examples stay visible. Expand **Review recipe changes** to compare changed settings, including rules that affect none of the examples. Choose **Full plan** to inspect every example, script and setting. [Approval applies to the entire revision](docs/policy.md), whichever view you use.

## Include a filtered source file

If a source module such as `secrets.ts` is missing from a test workspace, open **Test rules → Source allowlist → Manage files** on the coordinator. For a pending test proposal, choose **Full plan → Edit allowlist** on that proposal to keep its checks. Review the file locally before including it. Only its exact path and fingerprint can be approved for this project. [Review limits and how to renew or remove an entry](docs/storage.md#source-allowlist).

## Stop tracking a project

Select **Atlas** in the sidebar, open **Settings**, choose **Remove project** and confirm the name. The CLI equivalent is `ziportal project remove Atlas`. Close previews and let active checks or snapshot updates finish first. Resolve any pending snapshot recovery before removing the project.

The checkout, extra source folders, preview profiles and offline copies stay on disk. Ziportal removes the registration, local approvals and preview selections. The startup hook stops matching that checkout. Private history and snapshot ownership records remain in the application data directory.

- On the coordinator, removal stops queued checks, withdraws project access and cancels unused pairing codes that include the project. Paired devices can keep their offline copies.
- On a companion, removal stops tracking on that device. Other projects on the pairing keep working. To withdraw a device's authorization at the source, use **Devices → Revoke** on the coordinator. This affects all projects on that device grant.
- To use Atlas again, choose **Add project** and select its existing folder. This creates a new project with the default fixture rules. Use a new or empty folder for its snapshots. If you rejoin the exact same project ID on a companion, you can relink a verified, unchanged offline copy.

## Use the CLI

After the build, run `node dist/src/cli.js --help` from this repository or [install the local CLI archive](docs/packaging.md#command-line-archive). The example below assumes the installed command. All commands support `--json`, and `-p` selects a registered project when outside its checkout.

```sh
ziportal project add /path/to/checkout --name sample
ziportal -p sample submit fixture.pass
ziportal -p sample list
ziportal -p sample worker --once
ziportal -p sample result JOB_ID
```

The running desktop companion may collect the job before the one-shot worker. Run `npm run demo` for an isolated CLI walkthrough with a coordinator restart, snooze, resume, one accepted result and revocation. It creates two disposable application directories and listens on loopback.

| Task | Command |
| --- | --- |
| Inspect selected checks and reasons | `ziportal plan` |
| Preview Stage or Release without dispatch | `ziportal plan --milestone stage` or `ziportal plan --milestone release` |
| Dispatch a checkpoint and return immediately | `ziportal plan --run` |
| Request a fresh full run | `ziportal plan --run --milestone full` |
| Preview cancellation of an older plan’s waiting checks | `ziportal cancel --plan PLAN_ID --dry-run` |
| Cancel a queued job or one plan’s exclusive waiting checks | `ziportal cancel JOB_ID` or `ziportal cancel --plan PLAN_ID` |
| Inspect a replacement on current source, then dispatch | `ziportal replan PLAN_ID` then `ziportal replan PLAN_ID --run` |
| Check the gate for that exact plan | `ziportal gate PLAN_ID` |
| Require a Windows desktop companion for a fixture | `ziportal submit fixture.pass --target windows --desktop` |
| Inspect attempt history or read a result | `ziportal inspect JOB_ID` or `ziportal result JOB_ID --wait 10` |
| Pause new work locally | `ziportal snooze 30m` or `ziportal snooze plugged` |
| Resume new work | `ziportal resume` |
| Inspect runner limits and capabilities | `ziportal settings` |
| Set this device's maximum check budget or clear it | `ziportal settings --max-seconds 3600` or `ziportal settings --max-seconds auto` |
| Check local preview readiness without running project code | `ziportal sessions` then `ziportal preview-check --session SESSION_ID` |
| Recommend Electron Vite for local review | `ziportal preview-setup --adapter electron-vite --session SESSION_ID` |
| Choose a source and open a preview | `ziportal sessions` then `ziportal preview --session SESSION_ID --profile sandbox` |
| Check a preview receipt | `ziportal preview-status REQUEST_ID` |
| Publish verified source and install it locally | `ziportal publish checkpoint --plan PLAN_ID` then `ziportal sync` |
| Recover an interrupted update or restore the previous copy | `ziportal recover` or `ziportal rollback` |
| Remove local approval for revision 2 | `ziportal project distrust sample --revision 2` |
| List tracked projects or stop tracking one | `ziportal project list` or `ziportal project remove sample` |

Run these commands from the enrolled checkout or add `-p sample`. A result exits with status 0 for a pass, 1 for a failed check or error and 2 for pending, exhausted, cancelled or retired work. A gate exits with status 2 until verification is complete. The guarantee is **one accepted result per job**. Expired attempts can execute again. Use retry-safe checks.

## Pair a companion

For a Mac and a Windows laptop, start with the [Windows installation and connection check](docs/hardware-checks.md#connect-a-windows-desktop-to-a-mac). To test the application itself, follow [Run Atlas on the Windows companion](docs/hardware-checks.md#run-atlas-on-the-windows-companion) for source access, a targeted test, sandbox previews and a verified offline copy.

1. Put both devices on the same trusted private network. On the coordinator select the project, open **Devices** and choose **Use Tailscale**. Confirm the interface belongs to your tailnet. Keep loopback selected for a same-machine test.
2. Decide which projects to share. A default grant allows built-in fixtures and reading project results. **Share source, checks and previews** also gives the paired device access to snapshots and the trusted task path. Create a single-use code and enter it with the coordinator address on the companion within five minutes.
3. Review the current recipe under **Test rules** on the companion before granting local trust. Enable **Allow remote previews** on that device to receive remote window requests. Manual previews and automated testing have independent controls.
4. **Stop sharing** pauses the desktop listener. **Revoke** invalidates the device grant for every project on that pairing. Existing copies on the other device remain there.

The desktop uses an outbound companion connection to an explicit loopback or tailnet address. Private HTTP requires the protected network. Never expose the listener to the public internet. See [connection and authorization](docs/queue.md#connection-and-authorization) for CLI setup and TLS options.

### Device roles and remote approvals

Every new pairing starts as a **Runner**. On the coordinator, select a project and open **Devices**. Next to a source-enabled companion, change **Runner** to **Admin** and confirm **Make Admin**. Grant this only to a device you trust to authorize code execution on the coordinator. Each project has its own roles. A device paired for built-in checks alone cannot become an Admin.

| Permission on the selected project | Runner | Admin |
| --- | --- | --- |
| Run checks allowed by the pairing and local trust | Yes | Yes |
| Inspect and approve proposed revisions | No | Yes |
| Trust that revision on the coordinator by approving remotely | No | Yes |
| Change another device’s role or grant trust on another companion | No | No |

To work with a headless coordinator, leave its Ziportal listener running. On an Admin companion, open **Test rules**, compare the proposal, commands and file fingerprints, then choose **Approve revision → Approve and trust**. This activates the revision and trusts it on the coordinator in one transaction. Choose **Trust revision** on the companion after reviewing its local access. Other companions keep their own trust decisions.

To withdraw this permission, change **Admin** back to **Runner** on the coordinator. Existing approvals stay in place. See [device roles and the CLI](docs/policy.md#device-roles) for details.

## Set up Codex

Install the [Ziportal skill](integrations/codex/ziportal/SKILL.md) **once per Codex user on each development machine**. Configure tests on the project's coordinator and review native previews separately on each destination. A machine that only runs assigned jobs needs the desktop and the [worker toolchain](docs/runner.md), with no Codex setup.

1. **Choose one coordinator.** [Start Ziportal](#start-locally) and use **Add project** on the working checkout. For another device, [pair it](#pair-a-companion) with **Share source, checks and previews** to run project scripts. To develop there too, use **Snapshots → Link checkout** on its existing Git clone. Keep the replaceable snapshot folder separate. Avoid registering the same project again on the companion.
2. **Install the CLI and skill.** Follow the [Mac or Windows CLI instructions](docs/packaging.md#command-line-archive) using Node.js 24.13 or newer. Check `ziportal --version` (`ziportal.cmd --version` in PowerShell). Review the [installer](scripts/install-codex.mjs) and [optional hook](integrations/codex/ziportal/scripts/session-start.mjs). From the **Ziportal repository root** on each development machine, run

   ```sh
   node scripts/install-codex.mjs --skill --hook
   ```

3. **Check discovery.** Review the exact startup command under **Codex Settings → Hooks** and approve it if expected. Omit `--hook` during installation to use the skill alone. In a fresh Codex session in the **project checkout**, confirm that `$ziportal` is available and `ziportal project current` identifies the right project. The coordinator reports `authority: true`. A linked companion reports `false`.
4. **Prepare and review the tests.** Give the prompt below to the coordinator's project agent. Review its proposal in **Test rules**, including the actual scripts, paths, examples and platforms. Choose **Approve revision** only when satisfied. For approval on the coordinator, use **Trust revision** separately on each executing device. [Remote approval by an Admin](#device-roles-and-remote-approvals) includes coordinator trust. On the companion, use **Devices → Refresh projects** if the revision is missing.
5. **Verify a real check.** Tell the agent when trust is complete. Confirm the dispatched plan ran a project suite on each intended platform and the [gate verified its snapshot](docs/codex.md#verify-a-checkpoint). A passing `fixture.pass` proves queue delivery only.
6. **Review live preview.** If the project has a UI, [review the recommended setup](#set-up-live-preview) on each device that will run it. An agent can check readiness and stage a recommendation. Keep control of native execution, live source sharing, incoming requests and profile selection.

Already installed? Review the changes, then run `node scripts/install-codex.mjs --update-skill` on each development machine. This backs up and updates only the installed instructions. See [updates, discovery and troubleshooting](docs/codex.md#update-an-existing-skill) for existing sessions.

### One-time project prompt

Paste this into the project's Codex chat on the coordinator. Adjust the platforms if you need only one.

```text
Use $ziportal to prepare tests and live preview for this enrolled project.
Confirm the coordinator and available devices. Read the repository
instructions, scripts, test entry points, dependencies, lockfiles and CI.
Review what a snapshot would include before capturing it. Keep private
data and credentials out.

Inspect the active rules, inventory, open reviews and pending proposals.
Preserve existing coverage. Start with a real, low-risk npm check that can
run in a clean workspace on macOS and Windows. Flag unsupported prerequisites.
Propose a private recipe with pinned scripts, paths, inputs, platform targets,
fallback, milestone requirements and examples for mixed and unknown changes.
For native or long checks, identify the required runtime, tools and assets.
Pin any necessary preparation and cleanup scripts. Justify time limits from
observed runs. Report missing capabilities and any required isolation.
Leave device limits and access settings to me.
Design Routine, Stage, Full and Release around this project's risks and CI.
Show which suites would run for typical edits, which paths should raise the
level and why, and whether any checks belong only at Release. Call out any
reduction in coverage. Keep current behavior where a change has no benefit.
Reuse an equivalent proposal. Show the ID, selection changes and coverage gaps.
Leave approval and trust to me. Wait for my confirmation before dispatch.

For a project with a UI, check the local preview session and prerequisites.
Stage a suitable web, Electron or Electron Vite recommendation for my review.
Explain whose edits would run here and on a companion. For Electron Vite,
check the local live source setting and identify what I need to review on
each device. Preserve working setups. Leave installation, builds, launches,
source sharing, permissions and any use of real app data to me.

After I confirm, recheck the revision, devices and full plan. If it covers
the intended checks and platforms, dispatch it and verify the exact gate.
Report the snapshot, plan, actual workers, job results and outstanding work.
Keep the repository's required checks and release process in place.
```

### Everyday development

Give the agent your normal feature or fix request. When the skill is active, it checks for enrollment, reviews how changes affect test selection and verification levels, and proposes repairs before handoff, even with no startup warning. It also rechecks preview readiness when entry points, dependencies, lockfiles or launch configuration change. It leaves working setups alone and flags any need to review native access again on each affected device. The startup hook only reports existing reviews in trusted checkouts.

For a standing reminder in a project's `AGENTS.md`, use the [optional repository instruction](docs/codex.md#everyday-development). Skill selection depends on the session. No background process edits your rules.

Use this optional audit prompt after a migration or a missed regression. Routine maintenance needs no separate prompt.

```text
Use $ziportal to audit this project's current test selection against recent
changes and CI. Look for missed coverage, stale script pins, redundant runs,
runtime drift, repeated timeouts and changes that should raise the
verification level. Compare suites across levels and explain any Release-only
checks. Reuse equivalent proposals and propose only necessary repairs with
examples. Check the preview adapter, live source settings and prerequisites
for drift. Leave activation, trust, permissions and profile selection to me.
```

## State and trust

The private application directory defaults to `~/Library/Application Support/Ziportal` on macOS, `%LOCALAPPDATA%\Ziportal` on Windows and `$XDG_STATE_HOME/ziportal` or `~/.local/state/ziportal` on Linux. Set `ZIPORTAL_HOME` to an isolated directory for experiments. Keep that folder private and outside checkouts. It contains the local SQLite database, credentials, snapshot objects, dependency caches and preview profiles.

- One coordinator owns each project's catalog, queue, reviews and evidence. A transaction records the submitted plan and its jobs. Evidence is scoped to the source, suite and target. A release request starts fresh.
- Each worker chooses what it trusts and how much capacity to offer. It pulls assignments, renews leases, stores pending completions and reconciles them on reconnect. Results from stale attempts receive no credit. **Test rules → Trusted on this device → Remove trust** withdraws local approval without unpairing or deleting files.
- Approved scripts use scratch directories with a limited environment. Review each suite's [file and network permissions](docs/runner.md#restricted-execution) and its dependencies. Only enroll and share sources you trust. The checks are unsuitable for hostile code.
- Web previews use a private Vite server and a sandboxed Electron window. [Native previews](docs/preview-host.md) run local or explicitly shared project code with your permissions. Offline copies change only on sync, recovery or rollback. Normal Git operations belong in the original checkout.
- [Codex integration](docs/codex.md) is optional. Local notifications are the default. No model call is needed for scheduling or test selection.

![Activity in light mode showing individual attempts and their durations](docs/images/activity-light.png)

## Build and verify

```sh
npm run check
npm test
npm run test:all
npm run measure:storage
npm run measure:history
```

The full suite includes the Node tests, restart demo, private preview, Atlas, accessibility checks and a two-companion UI workflow. Screenshots go to `out/desktop/`. `npm run package:mac` and `npm run package:windows` produce unsigned local builds under `release/`. No publishing or CI dispatch is part of these commands.

| Guide | Subject |
| --- | --- |
| [Implementation and validation](docs/progress.md) | Architecture, observed results and outstanding platform checks |
| [Queue and companion](docs/queue.md) | Pairing, leases, resource limits and power policy |
| [Codex integration](docs/codex.md) | User skill, checkout detection, proposals, verification and optional notifications |
| [Test selection](docs/policy.md) | Verification levels, script approval, examples, evidence and repair budgets |
| [Execution](docs/runner.md) | Runtime discovery, environment and dependency reuse |
| [Live preview](docs/preview-host.md) | Source sessions, renderer boundaries and profiles |
| [Managed copies](docs/storage.md) | Capture, transfer, active process checks and rollback |
| [Measurements](docs/measurements.md) | Storage, idle refresh and paired response sizes |
| [Design references](docs/design-references.md) | Visual decisions and keyboard behavior |
