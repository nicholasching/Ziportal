# Ziportal

Ziportal queues development checks for your own machines, opens a live preview on a chosen desktop and keeps an optional source copy usable offline. A Mac or PC can coordinate work and run checks at the same time. The CLI, menu bar and system tray share the same local state.

**Development preview · 0.1.14** · [What has been tested](docs/progress.md) · [Desktop builds](docs/packaging.md) · [Try the sample project](examples/README.md)

[Set up Codex on your devices](#set-up-codex) · [Copy the project setup prompt](#one-time-project-prompt) · [Maintain test coverage](#everyday-development)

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

For your own project, use **Add project** and select the actual checkout. Review [what gets captured](docs/storage.md) and [what can execute](docs/runner.md) first. Generic live preview supports a self-contained web renderer. A native shell, existing personal profile or custom build pipeline requires a reviewed adapter.

In **Settings → Latest checks**, choose **Status line** for four stages on every check, or **Hybrid** to include elapsed-time bars and retry branches. This choice applies to all projects on the current device. Hover over a symbol to see [what it means](docs/design-references.md#reading-the-cards).

## Compare devices

To change [how a computer appears to peers](docs/queue.md#device-names), open **Settings → This device → Device name** on that computer. Enter a name and press Enter or choose **Save name**. Ziportal uses it across projects. Online peers refresh automatically. Offline peers update when they reconnect. The local row still says **This device**. Renaming keeps your pairing, test targets and operating system name intact.

On **Overview**, choose a source, profile and destination. The preview button changes to **Stop preview** when the chosen window is running, including after a manual launch on the other computer. Remote control requires two updated desktops, source access, trust and permission on the receiving device.

Open **Snapshots → Source and snapshots** to see each device's branch, local edits and tracking status. When at least two connected devices report linked commits, one graph below the list shows whether they share a commit or how far apart they are. Click the GitHub name on a local checkout to open its repository. The [device status guide](docs/storage.md#compare-checkouts-and-snapshots) explains how to link an existing checkout and read the graph.

![Two Atlas devices on divergent commits, each in sync with its own tracking branch](docs/images/paired-snapshots.png)

## Include a filtered source file

If a source module such as `secrets.ts` is missing from a test workspace, open **Test rules → Source allowlist → Manage files** on the coordinator. For a pending test proposal, choose **Edit allowlist** on that proposal to keep its checks. Review the file locally before including it. Only its exact path and fingerprint can be approved for this project. [Review limits and how to renew or remove an entry](docs/storage.md#source-allowlist).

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
| Dispatch a checkpoint and return immediately | `ziportal plan --run` |
| Request a fresh full run | `ziportal plan --run --milestone full` |
| Check the gate for that exact plan | `ziportal gate PLAN_ID` |
| Require a Windows desktop companion for a fixture | `ziportal submit fixture.pass --target windows --desktop` |
| Inspect attempt history or read a result | `ziportal inspect JOB_ID` or `ziportal result JOB_ID --wait 10` |
| Pause new work locally | `ziportal snooze 30m` or `ziportal snooze plugged` |
| Resume new work | `ziportal resume` |
| Inspect runner limits and capabilities | `ziportal settings` |
| Choose a source and open a preview | `ziportal sessions` then `ziportal preview --session SESSION_ID --profile sandbox` |
| Publish verified source and install it locally | `ziportal publish checkpoint --plan PLAN_ID` then `ziportal sync` |
| Recover an interrupted update or restore the previous copy | `ziportal recover` or `ziportal rollback` |
| Remove local approval for revision 2 | `ziportal project distrust sample --revision 2` |
| List tracked projects or stop tracking one | `ziportal project list` or `ziportal project remove sample` |

Run these commands from the enrolled checkout or add `-p sample`. A result exits with status 0 for a pass, 1 for a failed check or error and 2 for pending or exhausted work. A gate exits with status 2 until verification is complete. The guarantee is **one accepted result per job**. Expired attempts can execute again. Use retry-safe checks.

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

Install the [Ziportal skill](integrations/codex/ziportal/SKILL.md) **once per Codex user on each development machine**. Configure the tests **once per project on its coordinator**. A machine that only runs assigned jobs needs the desktop and the [worker toolchain](docs/runner.md), with no Codex setup.

1. **Choose one coordinator.** [Start Ziportal](#start-locally) and use **Add project** on the working checkout. For another device, [pair it](#pair-a-companion) with **Share source, checks and previews** to run project scripts. To develop there too, use **Snapshots → Link checkout** on its existing Git clone. Keep the replaceable snapshot folder separate. Avoid registering the same project again on the companion.
2. **Install the CLI and skill.** Follow the [Mac or Windows CLI instructions](docs/packaging.md#command-line-archive) using Node.js 24.13 or newer. Check `ziportal --version` (`ziportal.cmd --version` in PowerShell). Review the [installer](scripts/install-codex.mjs) and [optional hook](integrations/codex/ziportal/scripts/session-start.mjs). From the **Ziportal repository root** on each development machine, run

   ```sh
   node scripts/install-codex.mjs --skill --hook
   ```

3. **Check discovery.** Review the exact startup command under **Codex Settings → Hooks** and approve it if expected. Omit `--hook` during installation to use the skill alone. In a fresh Codex session in the **project checkout**, confirm that `$ziportal` is available and `ziportal project current` identifies the right project. The coordinator reports `authority: true`. A linked companion reports `false`.
4. **Prepare and review the tests.** Give the prompt below to the coordinator's project agent. Review its proposal in **Test rules**, including the actual scripts, paths, examples and platforms. Choose **Approve revision** only when satisfied. For approval on the coordinator, use **Trust revision** separately on each executing device. [Remote approval by an Admin](#device-roles-and-remote-approvals) includes coordinator trust. On the companion, use **Devices → Refresh projects** if the revision is missing.
5. **Verify a real check.** Tell the agent when trust is complete. Confirm the dispatched plan ran a project suite on each intended platform and the [gate verified its snapshot](docs/codex.md#verify-a-checkpoint). A passing `fixture.pass` proves queue delivery only.

Already installed? Review the changes, then run `node scripts/install-codex.mjs --update-skill` on each development machine. This backs up and updates only the installed instructions. See [updates, discovery and troubleshooting](docs/codex.md#update-an-existing-skill) for existing sessions.

### One-time project prompt

Paste this into the project's Codex chat on the coordinator. Adjust the platforms if you need only one.

```text
Use $ziportal to configure testing for this enrolled project. Confirm the
coordinator and available devices. Read the repository instructions, scripts,
test entry points, dependencies, lockfiles and CI. Review what a snapshot
would include before capturing it. Keep private data and credentials out.

Inspect the active rules, inventory, open reviews and pending proposals.
Preserve existing coverage. Start with a real, low-risk npm check that can
run in a clean workspace on macOS and Windows. Flag unsupported prerequisites.
Propose a private recipe with pinned scripts, paths, inputs, platform targets,
fallback, milestone requirements and examples for mixed and unknown changes.
Reuse an equivalent proposal. Show the ID, selection changes and coverage gaps.
Leave approval and trust to me. Wait for my confirmation before dispatch.

After I confirm, recheck the revision, devices and full plan. If it covers
the intended checks and platforms, dispatch it and verify the exact gate.
Report the snapshot, plan, actual workers, job results and outstanding work.
Keep the repository's required checks and release process in place.
```

### Everyday development

Give the agent your normal feature or fix request. When the skill is active, it checks for enrollment, reviews how the changes affect test selection and proposes repairs before handoff, even with no startup warning. It leaves correct rules alone. You review proposals and trust new scripted revisions. The startup hook only reports existing reviews in trusted checkouts.

For a standing reminder in a project's `AGENTS.md`, use the [optional repository instruction](docs/codex.md#everyday-development). Skill selection depends on the session. No background process edits your rules.

Use this optional audit prompt after a migration or a missed regression. Routine maintenance needs no separate prompt.

```text
Use $ziportal to audit this project's current test selection against recent
changes and CI. Look for missed coverage, stale script pins and redundant
runs. Compare existing proposals, propose only necessary repairs with examples,
and explain what would change. Leave activation and trust to me.
```

## State and trust

The private application directory defaults to `~/Library/Application Support/Ziportal` on macOS, `%LOCALAPPDATA%\Ziportal` on Windows and `$XDG_STATE_HOME/ziportal` or `~/.local/state/ziportal` on Linux. Set `ZIPORTAL_HOME` to an isolated directory for experiments. Keep that folder private and outside checkouts. It contains the local SQLite database, credentials, snapshot objects, dependency caches and preview profiles.

- One coordinator owns each project's catalog, queue, reviews and evidence. A transaction records the submitted plan and its jobs. Evidence is scoped to the source, suite and target. A release request starts fresh.
- Each worker chooses what it trusts and how much capacity to offer. It pulls assignments, renews leases, stores pending completions and reconciles them on reconnect. Results from stale attempts receive no credit. **Test rules → Trusted on this device → Remove trust** withdraws local approval without unpairing or deleting files.
- Approved scripts run as the signed-in user in scratch directories with a limited environment. They can execute project code. Only enroll and share sources you trust. The checks are unsuitable for hostile code.
- A live preview uses a private Vite server and a local sandboxed Electron window. Offline copies change only on sync, recovery or rollback. Normal Git operations belong in the original checkout.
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
| [Test selection](docs/policy.md) | Script approval, examples, evidence and repair budgets |
| [Execution](docs/runner.md) | Runtime discovery, environment and dependency reuse |
| [Live preview](docs/preview-host.md) | Source sessions, renderer boundaries and profiles |
| [Managed copies](docs/storage.md) | Capture, transfer, active process checks and rollback |
| [Measurements](docs/measurements.md) | Storage, idle refresh and paired response sizes |
| [Design references](docs/design-references.md) | Visual decisions and keyboard behavior |
