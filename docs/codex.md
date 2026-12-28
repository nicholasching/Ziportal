# Optional Codex support

Start with the [setup checklist and project prompt](../README.md#set-up-codex). Scheduling, selection, preview and result retrieval all work without Codex. Install the integration wherever you develop with Codex. A device that only runs assigned jobs needs no agent credentials, skill or hook.

| Component | When it acts | What it does |
| --- | --- | --- |
| User skill | During relevant work in a Codex session | Checks enrollment, reviews test selection and verification levels, proposes rules on the coordinator and checks local preview readiness |
| Optional startup hook | At startup or resume in a trusted, linked checkout with open reviews | Supplies a project ID, review count and fixed reminder |
| Coordinator | When inspecting or dispatching a plan | Selects approved checks for a source snapshot and tracks the evidence |
| Owner | Before activating a proposal or allowing execution | Reviews changes, approves the revision and grants device-local trust. Reviews native preview access separately |

## Install for one user

Install the [local CLI archive](packaging.md#command-line-archive) first. The desktop, CLI and skill have separate installers. Make sure Codex can run the CLI and uses the same Ziportal data directory as the desktop. Review the [skill](../integrations/codex/ziportal/SKILL.md), [read-only hook](../integrations/codex/ziportal/scripts/session-start.mjs) and [installer](../scripts/install-codex.mjs). Run this from a reviewed Ziportal source checkout on each development device.

```sh
node scripts/install-codex.mjs --skill --hook
```

Omit `--hook` for the skill alone. The installer uses `CODEX_HOME` or `~/.codex`, preserves unrelated hook entries, and refuses to overwrite an existing Ziportal skill. It copies the files so changes in a Git checkout cannot silently change the installed script. Open **Settings → Hooks** or type `/hooks` in the Codex CLI to [review and trust the exact hook](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks). Reload skills or start a new session if the skill is not visible.

For startup or resume, the hook resolves the working directory against trusted local checkout bindings. An exact, unique project match with outstanding reviews can inject the validated project ID, review count and a fixed instruction to run `ziportal rules check`. Missing databases, unregistered directories, nested unrelated Git checkouts, ambiguous matches and projects with no reviews produce no output. The hook reads a local database and executes no project code. Verification still checks the policy when the hook is absent.

Run the installer with the Node executable you intend to keep. Its absolute path becomes part of the reviewed hook command. In PowerShell, use `ziportal.cmd` in place of `ziportal` in the examples below. If a project uses an older Node version, a separate Node installation can serve the CLI and hook. Check the desktop worker's reported Node and npm versions independently.

## Update an existing skill

Review the new instructions and any local edits in `$CODEX_HOME/skills/ziportal/SKILL.md` (default `~/.codex/skills/ziportal/SKILL.md`). From the updated Ziportal source checkout run

```sh
node scripts/install-codex.mjs --update-skill
```

Run this separately for each Codex profile you use. The command saves the old instructions beside the file as `SKILL.md.<unique-id>.bak`, then replaces only `SKILL.md`. Identical files need no backup. It leaves the hook script, registration, CLI and project settings alone. To restore a backup, review it and copy its contents back into `SKILL.md`.

Check that a fresh session can find `$ziportal` and describe when it maintains test rules and preview readiness. An agent that already read the old instructions can keep them in context. To use the update immediately in that chat, ask it to reread the installed `SKILL.md` before the next checkpoint. Updating the skill leaves existing recipes and device permissions unchanged.

## Check the project binding

Run these from the development checkout.

```sh
ziportal --version
ziportal project current
ziportal rules show
ziportal rules inventory
```

- **Coordinator** (`authority: true`). Confirm the checkout, revision and trust. Use the [one-time prompt](../README.md#one-time-project-prompt) here. This machine captures its working files and owns proposals, approvals, plans and gates.
- **Linked companion** (`authority: false`). Compare local changes against the imported recipe. Inventory reflects this machine's scripts. Describe any needed repair and example paths for the coordinator. Get the changes into the coordinator checkout through the project's normal Git workflow before testing them there. A paired job runs the coordinator's snapshot in scratch space. Linking a local clone does not send its working changes.
- **No matching checkout**. Check `ziportal project list`, the account, `ZIPORTAL_HOME` and the working directory. Use **Add project** on the coordinator. On a source-enabled companion, use **Snapshots → Link checkout** on the existing Git clone. Keep [managed copies](storage.md#compare-checkouts-and-snapshots) separate. A companion can run assignments without linking any clone. Changing a scripted project's checkout requires another trust review.

A project owner may review and approve an existing proposal on a [linked Admin device](policy.md#device-roles). Remote approval trusts that revision on the coordinator. The companion still requires local trust. This role does not change where the agent prepares proposals or dispatches plans.

If a project is missing on a paired device, try **Devices → Refresh projects**. Refresh only imports projects in the grant. To change the grant, create a new invitation with **Include other projects** for every additional project that should remain accessible. The same source permission applies to all selected projects. Wait for active work to finish before disconnecting and pairing again. Disconnect clears local trust for that pairing. Revoke an obsolete grant on the coordinator.

## Design verification levels

Use the [one-time prompt](../README.md#one-time-project-prompt) for a new project. To revisit an existing project, give the coordinator's agent this narrower request.

```text
Use $ziportal to review this project's verification levels against its
current scripts, CI, release process, available devices and recent failures.
Show what would run for a small edit, a shared interface change, a mixed
change and a release candidate. Compare requested and effective levels,
suite IDs, targets, reused evidence and blockers where available.

Recommend which changes need fresh Stage or Full checks, whether Stage can
focus on affected suites, and which checks must wait for an explicit Release.
Explain the cost and any coverage lost. Preserve working rules. If a change
is justified, prepare a proposal with examples covering promotion and an
unaffected path. Leave approval, trust and dispatch to me.
```

For a service, an API change might require fresh integration tests at Stage. For a desktop app, shared storage changes might need Full on every supported platform. A release-only package inspection can run against a candidate without publishing it. Use the project's actual scripts and risks to choose. [See an example recipe and selection rules](policy.md#verification-levels).

Compare the proposed suites and effective levels in **Test rules**. A broader selection can come from changed configuration or a missing baseline even if the level stays Routine. After approval, inspect the actual plan for the checkout. An approved recipe never replaces the project's CI or release requirements.

Before a [native preview](preview-host.md#share-live-source), inspect both devices. With live source enabled, a source edit can run on the receiving device under its account permissions. Check the selected session, live source indicator and device restrictions. Reserve any existing Electron profile for an owner-initiated local Default launch. Never use that profile in automated tests. A disposable profile alone cannot prevent native code from reaching files or the network.

## Plan native or long-running checks

Use the following prompt when a suite needs a compiled dependency, a graphical session or more time. Run it in the coordinator checkout. The agent can inspect and propose a [suite configuration](policy.md#preparation-and-time-limits) without executing the proposed commands.

```text
Use $ziportal to review this project's native and long-running checks.
Compare the scripts and CI with the current recipe, worker reports and
available results. Trace each setup, test and cleanup command. Identify
the runtime and ABI each binary must load under, required files, tools,
desktop access and connectivity. Explain any missing capabilities.

Propose only necessary changes. Pin existing npm scripts from inventory.
Keep lifecycle hooks off and protect required isolation. Use observed
phase durations to justify budgets. If timing data is missing, say so.
Show what would run, where it could run and any new access or cost.
Leave approval, device settings, installation and dispatch to me.
```

Review each pinned command in **Test rules**. A tool name or ABI report alone cannot prove that an add-on loads. Require a check that exercises the actual runtime. For a timeout, inspect the failing phase and distinguish a slow command from a missing tool or stalled download. A longer client wait leaves the [runner deadline](runner.md#execution-phases) unchanged. Any required [restrictions](runner.md#restricted-execution) need a supporting worker.

## Everyday development

An ordinary request such as “Move the parser into a shared package and update its tests” should trigger a coverage review. The agent checks old and new paths, consumers, test entry points and configuration even if no review is open. If the new path loses a consumer's suite or a minimum verification level, the agent proposes a repair with examples for that path, its consumers and an unrelated edit. If the checks and levels still fit, there is nothing to submit.

Changes to renderer entries, native launch code, dependencies, lockfiles or configuration also warrant a [local preview check](preview-host.md#prepare-a-preview-with-codex). An agent can stage an adapter recommendation on a linked companion. This grants no permissions. Each device needs initial approval for native code. Check [persistent preview trust](preview-host.md#persistent-preview-trust) before requesting another review. A compatibility or installation issue can block a trusted preview.

With Electron Vite on 0.1.16 or later, ask the agent on each machine to check `live` in `ziportal preview-check`. The coordinator can [share eligible edits](preview-host.md#share-live-source) with every paired device that has project source access. The companion must separately opt in to run them. Otherwise, it runs its own checkout. A local check cannot confirm the other machine's settings. Use this prompt on either device.

```text
Use $ziportal to check which source this device would run for Electron Vite.
Report the project role, session, live source choice and any missing local
prerequisites. Flag untracked file sharing, configuration drift and any
checks I need to make on the other device. Explain where to review access.
Leave permissions, personal data, profiles and launching the app to me.
```

Give the agent a Sandbox launch request only when you want to run the preview. Native code still has your OS permissions. Keep [existing app profiles](preview-host.md#choose-a-profile) under local user control.

For projects that want an explicit standing instruction, add this optional paragraph to the project's `AGENTS.md`.

```markdown
When making code, test or tooling changes, use the installed $ziportal skill
if available. Check enrollment from this checkout. If enrolled, review test
selection and effective verification levels against the actual changes before
handoff, even without a warning. Propose necessary rule repairs on the
coordinator or report them from a companion. Check script pins, runtime
requirements, timeouts and isolation when dependencies or tooling change.
Recheck preview readiness and live source settings when launch inputs change.
Leave approval, device settings, trust, sharing and profile choices to the
owner. Follow the required checks. If Ziportal is unavailable or unenrolled,
continue with the normal workflow.
```

For a dedicated review, use the [optional audit prompt](../README.md#everyday-development). See [how to prepare and review a proposal](policy.md#prepare-a-proposal-with-the-cli) for the exact commands and file format. If a required input exists in the checkout but is excluded from snapshots, identify the filter and flag it for the owner. Preserve existing [source exceptions](storage.md#source-allowlist) when editing unrelated rules. Leave file inclusion and fingerprint renewal to explicit review.

## Verify a checkpoint

After approval, confirm the current scripted revision is trusted on the coordinator and each intended worker. Inspect the [capture scope](storage.md) before checking or planning. Both commands store a local snapshot. For the first run, inspect a fresh full plan on the coordinator.

```sh
ziportal project current
ziportal devices
ziportal rules check
ziportal plan --milestone full
```

Check the snapshot, requested and effective levels, blockers, suite IDs, selection reasons and targets. For configured suites, review `preparation`, `timeouts`, `isolation` and any `missingPrerequisites` against the [worker reports](queue.md#matching-preparation-requirements). Full excludes suites reserved for Release. If ready and authorized, dispatch with the same options. Substitute IDs from the **dispatch** response. Repeat the two job commands for each job.

```sh
ziportal plan --milestone full --run
ziportal inspect JOB_ID
ziportal result JOB_ID --wait 30
ziportal gate PLAN_ID
```

Before dispatch, check `plan.overlaps` for matching work under the same policy and lineage. Compare the intended scope with `ziportal list` and `ziportal gate PLAN_ID`. Follow a matching in-flight plan when it satisfies the same request and freshness requirements. When replacing your own obsolete run, first inspect the new plan with the intended level, targets and extra suites. Preview the old queue with `ziportal cancel --plan OLD_PLAN_ID --dry-run`. If those checks are no longer needed, use `ziportal cancel --plan OLD_PLAN_ID`, then dispatch the new plan. Running and shared jobs keep going. A new snapshot never implicitly replaces an earlier one. See [queue controls](queue.md#policy-changes-and-cancellation) for individual jobs and project-wide cancellation.

A cancelled or superseded check is terminal. Inspect `ziportal replan PLAN_ID` to select work against the current source and policy. Confirm the new scope and authorization before adding `--run`.

Compare the dispatched snapshot with the reviewed one and each result's actual worker and platform with the request. Only `verified: true` on that plan establishes its gate. If the source changed, inspect a new plan. Pending work can mean a sleeping, snoozed, untrusted or incompatible worker. Inspect failure details locally. Keep outstanding gaps visible even after a wider run passes.

For everyday checkpoints, omit `--milestone full` on both commands. A matching minimum can raise Routine to Stage or Full. On the coordinator desktop, open the menu beside **Run checks** on **Overview** or **Activity** and choose **Preview plan** to inspect the same decision. Use `--extra SUITE_ID` to add an approved suite. Request Release explicitly with `--milestone release` when authorized. Report what ran, which evidence was reused and what remains unverified.

## Delivery

```sh
ziportal plan --run
ziportal plan --run --notify failures
ziportal plan --run --notify codex
ziportal notices
```

Each line dispatching a plan illustrates a separate choice. The default uses local results. Choose `failures` for an opted-in follow-up on failure or exhaustion, or `codex` for a follow-up after all submitted checks finish. A chat follow-up can consume a model turn. Use it only when the owner has opted in.

- The dispatching CLI takes the thread UUID from its own inherited `CODEX_THREAD_ID` and records the local host ID. A missing or invalid identity prevents automatic routing. The desktop never fills in a guessed chat.
- The companion reconciles durable notices against accepted results. Before a send, it asks the existing `codex app-server proxy` for that exact thread's status without turns. Only a confirmed idle thread is eligible. Busy threads defer, notices older than one day from readiness are suppressed, and a policy revision can invalidate an undelivered notice.
- A missing CLI, unavailable proxy or unloaded thread falls back to the local result. The companion does not start or restart a daemon. Set `ZIPORTAL_CODEX` to an absolute executable path if necessary. Keep the desktop companion running for OS notifications.
- A send reserves a single attempt and invokes `codex queue --thread THREAD_ID --message MESSAGE` using separate arguments and a fixed message containing a job or plan ID. The message omits diagnostics. There is no resume flag. An uncertain send is never retried automatically.
- Queue acceptance, processing and acknowledgement are separate. The sender cannot infer a model reply from queue acceptance. From the matching originating chat, use `ziportal notices --id NOTICE_ID --mark processed` after observing processing, then `--mark acknowledged` after an actual acknowledgement. Use `--mark seen` for a displayed local notice. A result remains retrievable throughout.

The desktop and long-running CLI companions service notices without agent polling. `ziportal notices --deliver` can perform a single explicit delivery pass on eligible opted-in records. Reading a result or finished gate from the originating caller can consume the pending follow-up. A notice failure never changes the check outcome.

## Test and remove

```sh
npm run build:core
node --test dist/test/hook.test.js dist/test/delivery.test.js
```

The tests use isolated directories and fake messaging. A separate manual trial delivered one physical-worker fixture result to a disposable idle chat. That trial used an independently confirmed idle status and the native queue command. Availability of an app-server proxy, long-idle delivery, and behavior after host updates need independent validation.

To remove support, disable the Ziportal hook, remove only its matching SessionStart command in the user's `hooks.json`, then remove the copied `skills/ziportal` folder after checking for local edits. Leave other hooks intact. Uninstalling the CLI or removing the skill does not delete application data.

For an already running app-server with a nonstandard Unix control socket, set `ZIPORTAL_CODEX_SOCKET` to its absolute path on the originating host. Use the socket associated with the same account and local Codex installation used for native queue delivery. The status check passes this path to `codex app-server proxy --sock`. Without an explicit path it uses the installed CLI default.

On macOS with a compatible Codex CLI, `npm run test:codex-proxy` exercises the real proxy executable against a temporary local test socket. The fixture supplies synthetic metadata for an idle, active, unloaded or mismatched thread. It neither opens a live conversation nor invokes the queue command.
