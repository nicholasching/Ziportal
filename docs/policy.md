# Project enrollment and verification policy

Each project has a stable UUID. The coordinator owns its versioned catalog. The registration database, local checkout and snapshot folder bindings, trust decisions, result evidence and review records belong in private application data. Keep them out of the source tree.

A new registration authorizes the harmless built-in fixture only. Its success proves queue delivery. Configure and review real suites before using a gate as evidence about the project. Discovery reads filenames and hashes package scripts without loading project code. A catalog advertises the framework, safe script names and approved recipe. It carries no checkout, store, user profile, command body or device-local trust decision. Imported revisions start untrusted.

The companion replays the selection examples before accepting a new catalog. A stale revision, a conflicting update with the same version, or failing examples leave the active catalog, trust and folder choices intact. Keep development checkouts separate from replaceable snapshot folders. A combined rebind cannot swap the old folder roles.

Open **Test rules** to review a proposal or accept a revision. Each proposal opens in **Changes**. The comparison shows examples whose checks or effective verification level changed. It also shows any failed expectation. **Review recipe changes** compares changed definitions, including added and removed items, even when the example outcomes stayed the same. Switch to **Full plan** for every comparison, pinned command, proposed file exception and verification level. Expand **Review full recipe** to compare both complete configurations. Approval always covers the entire proposal.

Each proposed suite has a compact row with the mode and number of commands. Shared permissions appear once. Permission changes and missing commands stay visible. Expand a row to inspect tool requirements, time limits, preparation, execution and cleanup before approving. The desktop shows the npm script body when its current text matches the pinned fingerprint. Expand **Script fingerprint** for the full digest. Devices with source access can request matching command text for the active revision. An Admin can also inspect pending proposals and their pinned commands for that project. Ziportal keeps script bodies out of the shared catalog and notice history. Project source can still contain the entire package manifest. A script may invoke other files, so review the source as well.

To withdraw approval, use **Test rules → Trusted on this device → Remove trust** or `ziportal project distrust <project> --revision <number>`. This closes the project's previews, disables incoming preview requests for that project, and stops new script execution and syncs on that device. A script that has already started can finish. The pairing, local folders, other devices and other projects keep their settings. Built-in connection checks remain available. Review the current recipe and use `ziportal project trust <project> --revision <number>` to authorize it again. Incoming preview requests remain off until enabled separately.

## Device roles

An Admin may approve a proposal already stored on the coordinator. This permits project scripts to run under the coordinator account and exact allowlisted files to enter snapshots. Assign this role only to a trusted source-enabled device. The role applies to one pairing and one project. Neither a device rename nor a new pairing transfers permission.

![An Admin linked to the selected project](images/device-roles.png)

On the coordinator, select your project, open **Devices** and use the role menu beside a companion. The CLI accepts the paired device ID from the coordinator’s device list.

```sh
ziportal -p sample devices
ziportal -p sample device-role <device-id> --set admin
ziportal -p sample device-role <device-id> --set runner
```

On the companion, `ziportal -p sample device-role` shows its current role while connected. **Test rules** shows pending proposals to an Admin. Compare the examples and open **Review recipe changes**. Check script bodies and file paths against the intended source. For allowlisted files the review shows fingerprints and paths. Inspect the file itself on the coordinator if needed. Choose **Approve revision → Approve and trust** only after this review. The equivalent CLI commands are `ziportal -p sample rules proposals` followed by `ziportal -p sample rules approve <proposal-id>`.

![An Admin confirming the revision and coordinator trust](images/paired-confirmation.png)

The coordinator verifies the pairing, role, proposal, base revision, pinned commands, source exceptions and examples. It activates and trusts the exact stored revision atomically. A failed trust check rolls back approval. Demotion invalidates open remote approvals and leaves the current trusted revision alone. The companion imports the new revision untrusted. Select **Trust revision** locally to allow it to execute. Other companions must do their own review. Approving on the coordinator itself keeps the existing local trust step.

## Prepare a proposal with the CLI

Use the [one-time project prompt](../README.md#one-time-project-prompt) or follow these steps in the coordinator checkout. Inspect the working tree, including new files and both paths of renames. Review the [capture rules](storage.md) before running the last two commands.

```sh
ziportal project current
ziportal rules show
ziportal rules inventory
ziportal rules proposals
ziportal rules check
ziportal plan
```

Check the actual selections even if findings are empty. A broad fixture rule can match every path without testing the application. Both check and plan capture source. In Git, the default includes tracked working changes. Review all nonignored new files before opting into `--include-untracked` on inspection and dispatch. `rules check` has no such option.

Base the candidate on `rules show`. Save the complete [recipe](../src/policy/types.ts) as private JSON outside the checkout. [Atlas](../examples/atlas-policy.json) demonstrates the format. Its paths, script fingerprint and optional sync smoke test are specific to that example.

- Use stable suite IDs. Select existing npm script names and copy their exact body hashes from `rules inventory`. Review indirect scripts, fixtures, dependency setup and [runner limitations](runner.md). Put mandatory file paths in `requires`.
- Use relative paths in each rule. Keep a conservative fallback and existing milestone requirements. To require both platforms, set `"targets": [{"platform":"macos"},{"platform":"windows"}]`. A suite's `platforms` limits where it is applicable. An unconstrained job can pass on one machine.
- Review [verification levels](#verification-levels) against the project's CI and risk. Include examples for affected, unaffected, mixed, moved, configuration and unknown paths. Each example supplies a name, paths and expected suite IDs. Check target applicability in the actual plan too.

If a mandatory source module is filtered, run `ziportal rules source-candidates` on the coordinator for eligible paths, byte counts and digests. The optional recipe field `sourceAllowlist` is an array of objects with only `path` and `digest`. Keep existing entries when updating unrelated rules. A proposal containing an exception requires [individual source review](storage.md#source-allowlist) and device trust even if it only runs fixtures. Never add an exception merely to clear a failing check.

Reuse an equivalent unapproved proposal whose `baseVersion` equals the current revision. Otherwise replace the placeholder below with the file path. The command stores a proposal in private coordinator state.

```sh
ziportal rules propose PRIVATE_RECIPE.json
ziportal rules proposals
```

Review every comparison's `before`, `after`, `expected` and `matches`. Highlight command changes and reduced coverage. If the active revision changes, compare against it again. The owner reviews the recipe in **Test rules → Review recipe changes** and selects **Approve revision**. After local approval, trust the new scripted revision separately on each intended device. An Admin’s remote approval includes coordinator trust. Then [verify a checkpoint](codex.md#verify-a-checkpoint). Passing examples alone cannot verify the application.

## From a fixture to an approved script

The service example below assumes a coordinator `Policy` instance, a registered checkout with a reviewed `npm run test` command, and an immutable manifest from `SnapshotStore.capture`. All paths in policies are relative to the source root. The script body hash must match the exact UTF-8 string from `package.json`. Review the body and source locally before approving these operations.

```ts
const candidate = {
  suites: [{
    id: 'unit',
    script: 'test',
    scriptDigest: policy.inventory(project.id).test,
    resources: { cpu: 2, memoryMb: 2048 },
  }],
  targets: [{ platform: 'macos' as const }, { platform: 'windows' as const }],
  rules: [{ id: 'logic', paths: ['src/**', 'test/**'], checks: ['unit'] }],
  fallback: ['unit'],
  examples: [
    { name: 'Logic', paths: ['src/feature.ts'], expected: ['unit'] },
    { name: 'Unmapped executable', paths: ['tools/new.js'], expected: ['unit'] },
  ],
};
const proposal = policy.propose(project.id, candidate);
console.table(proposal.comparisons);
```

Inspect the before/after comparison and proposed executable changes. A failed example or stale proposal cannot activate. The coordinator approves with `policy.approve(project.id, proposal.id)`. For this local flow, each executing machine must separately trust the exact current revision with `policy.trust(project.id, version)`. The runner checks the script pin again in the isolated workspace. Adding a suite to an untrusted catalog never enables its execution automatically. The [runner guide](runner.md) explains dependency preparation and isolation.

To opt into an application smoke test during [snapshot sync](storage.md), set the recipe's optional `smoke` field to a pinned automatic script suite ID such as `unit`. Ziportal runs the script on the prepared candidate before activation. A failed smoke test prevents activation. The probe receives no verification credit. Built-in fixtures, manual-only suites and unknown names are invalid smoke checks.

## Preparation and time limits

Starting with 0.1.16, an npm suite can opt into `preparation`, `timeouts` and `isolation` independently. Upgrade the coordinator and intended workers first. Existing recipes keep their previous behavior. Built-in fixtures and the suite selected for activation `smoke` reject all three fields. Use a separate, short smoke suite for sync.

Suppose a native test needs a compiler, the Node 24 runtime and a local source file. The proposed suite below builds the add-on, tests it and removes generated state. The project already has those three npm scripts. This example uses the policy API to obtain the pins. For a JSON proposal, copy the exact digests from `ziportal rules inventory` on the coordinator.

```ts
const pins = policy.inventory(project.id);
const nativeSuite: Suite = {
  id: 'native',
  script: 'test:native',
  scriptDigest: pins['test:native'],
  requires: ['native/addon.c'],
  preparation: {
    version: 1,
    runtimes: ['node:24', 'npm'],
    tools: ['cc'],
    steps: [{ script: 'build:native', scriptDigest: pins['build:native'] }],
    cleanup: [{ script: 'clean:native', scriptDigest: pins['clean:native'] }],
  },
  timeouts: { preparation: 1800, execution: 2400, overall: 5400 },
};
```

Add the suite to the full recipe, including path rules for the source, build and test code. Test its selection with an example. Check the scripts and any downloaded or generated inputs yourself. Pinning the text of a command cannot validate everything it invokes. Use `requires` for mandatory files that must already exist in the captured source.

- List `steps` and `cleanup` in execution order. Each entry accepts only `script` and `scriptDigest`. Review every command in **Test rules → Full plan → Review full recipe**, including **Prepare** and **Clean up**. For suites with these options the coordinator checks all pins when proposing, approving and trusting. A changed or missing command in a snapshot blocks the suite.
- Set `arch`, `desktop`, `runtimes`, `tools` or `network` inside `preparation` as needed. These requirements apply to the whole job and combine with the recipe targets. Use the names actually reported by [eligible devices](queue.md#matching-preparation-requirements). Set `desktop: true` for a graphical test. A network requirement asks for connectivity. Omitting it leaves normal network access unchanged.
- Use whole seconds from 1 through 86,400 for each [phase or overall deadline](runner.md#execution-phases). A timeout-only change needs no preparation section. Review the effect on [device limits](queue.md#device-time-limits).
- To require [OS restrictions](runner.md#restricted-execution), add a complete `isolation` object to the suite. For example, `{"filesystem":"restricted","installation":"online","runtime":"offline"}` permits network access for dependency installation and restricts all script phases to offline execution. Select `installation: "offline"` for local inputs only, or `runtime: "loopback"` for local TCP. An offline installation conflicts with `preparation.network: true`.

Inspect `ziportal plan` or **Preview plan** after activation. Opted-in checks report effective `timeouts`, any `preparation` or `isolation` settings and, when detected, `missingPrerequisites`. A capability warning can change as devices reconnect. Approval of changed pins, command order, requirements, budgets or restrictions retires the affected suite's passing baseline. A successful result must come from a worker reporting compatible capabilities.

## Verification levels

On the coordinator, use the menu beside **Run checks** on **Overview** or **Activity**. Choose a level and **Preview plan**. The requested level is a minimum. Check the effective level, any rule that raised it and the selected suites for each target. Previewing captures a local snapshot without dispatching jobs. Choose **Run checks** to dispatch, or add `--run` to the matching CLI command.

| Level | Inspect from the checkout | Selection |
| --- | --- | --- |
| Routine | `ziportal plan` | Compare changes with compatible passing baselines and include `required.routine`. |
| Stage | `ziportal plan --milestone stage` | Run fresh checks. The default includes all ordinary automatic suites. With `verification.stage` set to `affected`, include affected checks, `required.routine` and `required.stage`. |
| Full | `ziportal plan --milestone full` | Run every applicable ordinary automatic suite fresh. |
| Release | `ziportal plan --milestone release` | Run every applicable automatic suite fresh, including those reserved for Release. |

Ordinary suites are automatic suites outside `verification.releaseOnly`. Omitting `verification` preserves the existing broad Stage and combines Routine requirements with those of the effective level. With `verification` present, requirements accumulate through the effective level. Choose `"stage": "all"` to keep Stage broad.

The level alone cannot tell you which jobs ran. Initial coverage, configuration changes, required inputs, fallback rules and explicit `--extra SUITE_ID` requests still apply. An explicit extra can select a manual or release-only suite without raising the level.

Set `minimum` on a path rule to `stage` or `full` to raise verification when relevant inputs change against a baseline. The highest matching minimum wins across the plan. A first run without a baseline follows initial selection. A change can select every ordinary suite without promoting the plan. Release always needs an explicit request and has no effect on publishing permissions.

In the plan, `milestone` is the effective level. A promoted plan also reports `requestedMilestone` and the rule IDs in `promotedBy`. Compare `checks` with `reused` to distinguish planned checks from compatible earlier passes. Check `dispatch` and blockers before counting work as queued.

### Example for a shared service

Suppose a project already has pinned automatic suites named `lint`, `unit`, `integration`, `storage` and `package-check`. A change to the API should add integration coverage. Shared storage changes should exercise every ordinary suite. Only release candidates need the package inspection. This fragment shows the relevant fields of a proposal. Keep the complete suite definitions, other mappings and targets in the actual recipe.

```json
{
  "verification": { "stage": "affected", "releaseOnly": ["package-check"] },
  "required": { "routine": ["lint"], "stage": ["integration"] },
  "rules": [
    { "id": "widget", "paths": ["src/widget/**"], "checks": ["unit"] },
    { "id": "api", "paths": ["src/api/**"], "checks": ["unit"], "minimum": "stage" },
    { "id": "storage", "paths": ["src/storage/**"], "checks": ["storage"], "minimum": "full" }
  ],
  "fallback": ["unit", "integration"],
  "examples": [
    {
      "name": "Widget",
      "paths": ["src/widget/view.ts"],
      "expectedMilestone": "routine",
      "expected": ["lint", "unit"]
    },
    {
      "name": "API",
      "paths": ["src/api/query.ts"],
      "expectedMilestone": "stage",
      "expected": ["lint", "unit", "integration"]
    },
    {
      "name": "API and storage",
      "paths": ["src/api/query.ts", "src/storage/schema.ts"],
      "expectedMilestone": "full",
      "expected": ["lint", "unit", "integration", "storage"]
    },
    {
      "name": "Dependency update",
      "paths": ["package-lock.json"],
      "expectedMilestone": "routine",
      "expected": ["lint", "unit", "integration", "storage"]
    },
    {
      "name": "Release candidate",
      "paths": ["src/widget/view.ts"],
      "milestone": "release",
      "expectedMilestone": "release",
      "expected": ["lint", "unit", "integration", "storage", "package-check"]
    }
  ]
}
```

With compatible baselines, a Routine request for the API change becomes Stage. Adding the storage edit raises it to Full. The lockfile change selects the same suites at Routine. An explicit Release adds `package-check`. In an example, `milestone` sets the request and defaults to `routine`. Use `expectedMilestone` to check the effective level and `expected` for suite IDs. Inspect a real plan to confirm the reasons and per-target decisions.

Reserve only automatic suites for Release and keep at least one ordinary automatic suite. Keep `releaseOnly` IDs out of rule mappings, `initial`, `fallback`, lower-level `required` lists and the sync `smoke` check. A `manualOnly` suite remains opt-in even at Release. Review any lost coverage before adopting a narrower Stage or moving a suite to Release.

## Selection and gates

- `plan(project, manifest, options)` validates the project-scoped source digest. Without `reserve: true` it records an inspection and associated findings. It spends no fallback allowance and cannot verify a snapshot.
- At dispatch the application wraps planning and all queue submissions in one SQLite transaction. A rollback also undoes a new fallback reservation. Submit only checks with `dispatch` set. Independent checks can run while a mapping or another suite is blocked.
- A rule contains `id`, `paths` and `checks`. Use `*` within a path component or `**` as an entire component for recursive matching. Unsupported patterns, unknown fields, missing script pins and unknown suite references fail validation. `requires` lists exact mandatory source files. `manualOnly` suites can be explicitly added without making them default gates.
- Configure `targets` to enforce concrete platform requirements. A caller can refine a target or add another one. The configured platform cannot be silently dropped. Use architecture, worker, runtime, desktop and toolchain constraints when relevant. Success on a constrained target requires the observed environment to match. An unconstrained fixture uses `any`. An empty runtime list or `desktop: false` adds no constraint.
- Inputs are compared against the last matching successful manifest for each source lineage, suite, requested target and compatible policy definition. Both sides of moves and executable-bit changes count. Passing results retain the observed worker environment. Specify the applicable toolchain and architecture in the requested target to partition evidence at that precision. A pass for `any` cannot substitute for a subsequently requested Windows check.
- Dispatch order determines which successful baseline is newer. A late result on an earlier plan cannot displace a newer pass. A fresh verification of reverted content can advance a baseline even when the snapshot retains its original capture date. Approving a changed suite or mapping invalidates the affected baselines. Reverting that policy change requires new evidence for those suites.
- Routine checks use an idempotency key covering the project, manifest, policy revision, lineage, target and suite. The planner reevaluates an identical request when its passing baselines change. For example, after an explicit full run passes, a new routine plan on that exact snapshot may need no more jobs. The earlier blocked plan retains its original decision and the unresolved mapping remains open.
- Stage, Full and Release need fresh results for the checks selected at the [effective level](#verification-levels). The `required` map is additive. A failed, missing or stale result never advances a baseline.
- A narrow visual exception requires explicit CSS paths and `visualSelectors`. The supported subset accepts unchanged sequences of approved simple class selectors and properties with hex colors or limited pixel spacing. A changed selector, unsupported syntax, an added file or an executable CSS file is ineligible. A mixed change preserves ordinary rules. Manual review requires `policy.confirm(project, planId)` on the reserved plan. It never advances integration baselines.
- The visual requirement persists for the same lineage and snapshot across worker completion, restarts and unrelated policy edits. Each reserved plan with that requirement needs its own confirmation.
- `gate(project, planId)` reports outstanding, failed and passed checks plus blockers and manual review state. Only a reserved plan on the current, locally trusted version can be verified. Never accept evidence from worker-provided metadata directly. The application calls `record` only for matching results the coordinator accepted.

## Rule review and cost

An uncovered change opens a persistent review per project, subsystem and target. Missing or changed approved scripts and missing inputs are surfaced separately. The first optional wider run atomically reserves all affected causes. Identical requests reuse the reservation. Further snapshots with the same unresolved cause return **Rule review needed**. A full run or milestone still follows the normal gate. It does not close the review. A deliberate full verification on one snapshot gives no credit to future snapshots.

Review data includes sample paths, suggested checks, relevant snapshots and extra runner minutes. Shared job time is divided across causes and a replay cannot double count it. Reordering equivalent recipe entries preserves the allowance and applicable evidence. The review shows up to 32 sample paths. Approval checks every recorded path against the repaired mappings, including paths beyond that sample. Include representative passing examples for each repair rule on the affected targets. A missing script or required input still needs repair. Explicit retirement is available when the target really was removed. `reviews(project, true)` includes closed history.

The optional session hook resolves a canonical checkout first. An unbound directory, nested unrelated repository, ambiguous match or untrusted binding returns empty text. The hook emits only a project UUID, counts and fixed guidance. It never inserts a repository path or raw diagnostic into a chat.

## Reproduction and limits

```sh
npm run build:core
node --test dist/test/policy.test.js dist/test/policy-environment.test.js
```

The suite uses temporary checkouts and starts two real Node processes against one SQLite database. It covers restart, one automatic reservation, independent checks, rollback, script drift, isolation, scoped contexts, cumulative baselines, stale outcomes, fresh release evidence and visual confirmation. Platform identities in these tests are synthetic. No physical Windows execution or real chat delivery is implied. Path rules cannot discover every semantic dependency. Review policy examples and use mandatory broad verification for releases.
