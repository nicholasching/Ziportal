# Queue and companion

One coordinator owns the SQLite queue. A companion pulls work over an outbound connection and keeps its own database in its private application directory. The local companion can use the same database as the coordinator. Keep the application directory outside all source checkouts.

## Behavior

- A submission pins its project, snapshot, approved check, target and, for custom checks, policy version. Missing, sleeping, snoozed and mismatched devices leave it pending. API callers can submit an optional deduplication key for repeat routine work. Use a fresh request for a release.
- A transaction claims a single pending job and issues an attempt ID with a 60-second lease by default. Active workers renew at one third of the lease duration. A partial unique index permits one running attempt per job even with multiple writers. Reads and claims reconcile expired leases after coordinator restarts.
- A companion can request a fixture against its synced snapshot while disconnected. It retains the request locally and sends pending requests for the current pairing in order. The coordinator saves a receipt with the submitted job. If the acknowledgement is lost, retrying the same request returns the original job even after a restart or policy change. Reusing the request ID for different work is rejected.
- The worker stores a completed outcome locally before transmitting. On reconnect it flushes saved outcomes first. An authenticated completion must match project, worker, job, snapshot and active attempt. The result, terminal state and unique event commit together. Replaying an accepted outcome returns `duplicate`. Changed or late outcomes return `stale`.
- There is **one accepted outcome per job**. A retry may run the check again. Use isolated and retry-safe checks. The default limit is three attempts including interrupted, expired and revoked leases. Exhaustion emits one event and leaves verification unmet. An actual failed check records its failure immediately.
- The built-in checks are `fixture.pass` and `fixture.fail`. Both are deterministic and run without invoking another program. Remote project checks require a coordinator grant on the original invitation. Every project check also requires an exact local approval for its project, check ID and policy version. The worker checks trust again before calling the runner. The queue protocol has no shell command field. The `clean` flag distinguishes checks requiring fresh dependency preparation from routine work.
- Originating host and thread metadata remain on the coordinator. A worker receives the assignment without conversation metadata. A project-scoped application extension can expose job status and results to its paired clients.

## Policy changes and cancellation

When the coordinator approves a new policy, it retires checks still queued under older revisions in that project. The first upgrade to 0.1.22 also repairs previously stranded jobs. Activity shows **Retired** with an X on the final dot and the superseding revision. The API reports `superseded` and `supersededBy`. Standalone connectivity fixtures stay queued. A running attempt can finish and its history is preserved. An old check returned to the queue retires before another worker can take it.

A newer snapshot under the same policy leaves earlier work alone. On the coordinator, inspect `ziportal plan` before dispatch. The optional `plan.overlaps` groups matching suite and target pairs by active plan for the same project, lineage and revision. Compare snapshot IDs, counts and the exact scope. A match alone cannot establish that one run covers the other. Full and Release requests can intentionally repeat work.

| Coordinator command | Scope |
| --- | --- |
| `ziportal cancel JOB_ID` | One pending job, including all plans sharing it |
| `ziportal cancel --plan PLAN_ID` | Waiting jobs exclusive to one dispatched plan. The response lists skipped shared job IDs in `shared`. |
| `ziportal cancel --all-pending` | Every waiting job in the selected project, including standalone checks and other agents’ work |

Add `--dry-run` to any of these commands to preview the selection. Use full IDs from `ziportal list`. The actual command checks the queue again inside a transaction. If a worker has claimed a job, it keeps running. Plan and project cancellation skip claimed jobs. Single-job cancellation rejects a job that is no longer waiting. A successful response includes the affected count and jobs. The desktop also offers **Activity → expand a waiting check → Cancel queued check → Confirm cancellation**.

Cancelled and retired checks leave the queue immediately. They have no test result, count toward neither passes nor failures and block verification of the affected plan. A later passing plan cannot repair that gate. Earlier desktop versions can show these terminal states as exhausted.

Choose **Replan** on an affected coordinator check or inspect `ziportal replan PLAN_ID` before dispatching with `ziportal replan PLAN_ID --run`. This captures the current tracked checkout under the current policy. It carries forward the requested level, lineage, explicit extra checks and recorded target overrides. Older plans may lack target overrides. Inspect targets and missing prerequisites. For different options, untracked files or notification preferences, inspect and dispatch a new `ziportal plan` with those options instead. Verify the returned snapshot and gate.

## Pending checks on this device

Open the menu bar or system tray pop-up and look under **Automated tests**. **Idle** means this device is running zero checks across all projects. **1 check running** means a local worker has taken a check. The pending count is separate. An idle device can still have queued work or show activity on another device in the selected project.

The desktop counts pending checks across all enrolled projects after matching project grants, device ID, operating system, [worker prerequisites](#matching-preparation-requirements), [time limits](#device-time-limits) and local trust. Running and completed checks leave the count. An **Any device** check can appear on multiple eligible machines until one takes it.

The Activity link shows active work across the selected project. Its **issues** count covers failed checks and exhausted retries in the latest verification plan you or an agent started. Cancelled and retired checks are excluded. With no issues it shows **completed** for that plan. Inspecting a plan leaves these counts alone. Projects with only standalone checks use the latest snapshot.

On macOS the count sits beside the menu bar icon. Windows shows a blue count, capped at **99+**. Both restore the normal icon when the count is zero. When no checks are running locally and work is held, the Mac adds a reason such as **RAM**, and the Windows badge turns amber. Hover for the exact count and leading cause. Open quick controls for grouped reasons. **Automated tests** also shows this information in Overview and Settings.

| A check is running locally | This device is waiting for memory |
| --- | --- |
| ![One check running on this device](images/tray-running-dark.png) | ![Three eligible checks held by the memory budget](images/tray-memory-dark.png) |

The desktop requests totals on its existing worker poll. The last empty claim in a batch reports why the remaining matching checks could not start. Each check contributes one reason. Testing settings and power holds take precedence, then memory, CPU and exclusive resources. The smallest requirement in each group is compared with the scheduler’s remaining budget after reservations and recovery limits. Check names, paths and exclusive resource names stay out of the tray. Connection errors clear the report and stale reports expire. Both ends need 0.1.14 or newer for remote counts. Older peers can still run checks.

## Connection and authorization

The versioned JSON API uses POST requests beneath `/v1/`. The listener defaults to `127.0.0.1` and an ephemeral port. Use a literal Tailscale interface address for access from another device. Use a trusted HTTPS certificate with a matching tailnet hostname where available. Plain HTTP on a tailnet address requires explicit opt-in on both ends and relies on an existing private Tailscale connection. Check the interface and peer on each device. Address range checks alone cannot establish that traffic is routed through a VPN. Keep the listener private and restrict peer access.

A coordinator invitation selects the exact project list, expires in five minutes by default and can be used once. By default a remote worker may claim only fixtures. The coordinator can authorize custom checks when granting project source access. Trust the paired device as a producer of results for the permitted checks. The resulting per-device bearer credential is secret. The coordinator stores its digest. Keep the companion database private. Revocation invalidates authorization for new claims, renewals, completions and project operations, and releases in-flight leases. It cannot erase copies already delivered to a device.

The coordinator can promote an individual source-enabled pairing to [Admin](policy.md#device-roles) for one project. This lets the holder approve proposed rules and trust that revision on the coordinator. A fresh pairing always starts as Runner.

The authenticated project extension receives a coordinator-verified worker ID and project ID. Handlers must use those values for authorization and treat the body as untrusted data. They must enforce any additional source-sharing or operation-specific permission. The transport caps requests at 2 MiB and responses at 8 MiB. Browser-origin requests, redirects to other servers, arbitrary listener interfaces and remote queue administration are unsupported.

If pairing succeeds while the first catalog transfer fails, run `ziportal project refresh` or leave the paired companion running. It retries with backoff. A denied credential stops background retries across processes and restarts until an explicit refresh succeeds or the user pairs again. Use `ziportal disconnect` to forget the local credential, clear remote project approvals and retain cached catalogs and snapshots. A transfer checks the pairing between chunks and before registering the manifest. A coordinator can independently invalidate the original grant with `ziportal -p sample revoke <device-id>`.

Run `ziportal -p sample devices` on the coordinator to see current capabilities. A separate CLI process can query the live companion through an authenticated local socket or Windows named pipe. The companion registers its endpoint in the private application database during startup. Polling uses transient heartbeats without periodic presence writes. The process serving the heartbeat must be running.

### Device names

Choose a name that all paired devices may see, including those with fixture-only access. New pairings use the name entered at setup. To rename the current computer across projects, use **Settings → This device → Device name**. The name is saved locally and shared through the usual status exchange. Update both desktops to 0.1.12 or later for changes to appear in both directions.

The coordinator accepts a name update only for the authenticated worker. The companion remembers the last coordinator name for that pairing while offline. Device IDs still determine job assignments, preview targets and access. Reusing a name does not transfer any of these to a new device.

In this example the coordinator saves **Studio Mac** in Settings.

![Saving Studio Mac as the device name](images/device-name.png)

The companion then shows **Studio Mac** in Devices.

![The companion's device list after the rename](images/renamed-device-list.png)

### Project removal

Use `ziportal project remove NAME_OR_ID` or **Settings → Remove project**. The coordinator checks for active work and commits the changes to the registry, grants, enrollment codes, pending work, preview requests and notices in a single transaction. Existing terminal results remain in local history. Pending jobs close as interrupted so even an older local worker cannot claim them. Canceling an unused code affects the whole invitation. Existing grants for other projects survive.

A paired device that previously had access receives HTTP 410 for a retired project. It drops that project from its polling and worker scope, withdraws trust and keeps its offline registration and completed history until its owner removes them. An unrelated or revoked device receives the ordinary authorization error. A conflict with the name of a new project leaves both sets of files untouched. Remove the obsolete registration on the companion and choose **Devices → Refresh projects** to finish importing the replacement.

On a companion, removal narrows the local project list even while offline. A claim can specify the remaining projects, which the coordinator intersects with its own grant. The device forgets its credential when the last project leaves the pairing. The original device entry can still appear offline on the coordinator. Use **Revoke** there to invalidate that credential. Upgrade both ends before removing individual projects from a multi-project pairing. A new worker returns an unwanted lease from an older listener once and asks for an update before retrying.

## Node and npm

Run `ziportal settings` to check the CLI's selected toolchain. The desktop companion can have a different launch environment. Inspect its live worker entry for the actual Node version, ABI, architecture and npm version used for project checks. For example, a target can specify `runtimes: ["node:24", "npm"]` to accept Node 24 with npm. An exact `toolchain` also pins the Node patch release and ABI.

The desktop probes external Node and npm installations. It checks absolute PATH entries and common installation locations, including nvm, Homebrew, Volta and Windows Program Files. It skips checkout, snapshot store, private application and project `node_modules/.bin` paths. With multiple installations, set `ZIPORTAL_NODE` in the companion's launch environment to the absolute path of a trusted `node` or `node.exe` executable installed with npm 7 or newer. The CLI defaults to its own Node installation. An explicit invalid override disables project script execution. Restart the companion after changing the setting or upgrading the installation.

Without usable tools, unrelated fixtures still work and approved scripts remain pending. Dependency-free snapshot preparation can continue. Dependency installation requires both tools. Each worker pins the selected installation for its lifetime. The dependency cache and snapshot preparation keys include that installation's fingerprint. The queue records platform and version information without local executable paths.

## Matching preparation requirements

For [suites with preparation, timeouts or isolation](policy.md#preparation-and-time-limits), use 0.1.16 or later on all participating devices. The queue requires a worker reporting `executionVersion: 1`. It matches the suite's requirements together with the requested target, resource availability and local trust. The worker reads commands from the approved revision and rechecks prerequisites before execution.

Inspect `ziportal devices` on the coordinator for each worker's latest report. `ziportal settings` describes the local CLI environment. A desktop worker can have different tools and a graphical session.

| Requirement | How to read the report |
| --- | --- |
| `arch`, `desktop` | Match the architecture and require a desktop when the job needs a graphical session. |
| `runtimes` | Require every listed value. Workers report Node and npm names, major and exact versions, and the selected Node ABI as `node-abi:NUMBER`. |
| `tools` | The worker looks for known executable names such as `cc`, `c++`, `make`, `cmake`, `python3` and `msbuild` on its filtered search path. Names alone do not establish a compiler version or working SDK. Unknown tools remain unsatisfied. |
| `network` | A non-loopback interface suggests connectivity. The probe never contacts a registry or project service. A required network is separate from permission to use it. |
| `isolation` | The worker reports whether its local backend passed the [restriction probe](runner.md#restricted-execution). |

Use **Preview plan** or `ziportal plan` to look for `missingPrerequisites`. These hints reflect recent worker reports and can change after a reconnect or permission review. A queued job can wait for a capable worker. The plan's `dispatch` flag alone cannot prove a worker is ready or a check has passed.

## Device time limits

Open **Settings** on the device. Under **Capacity** or **Testing limits**, set **Maximum check budget (seconds)**. Leave the field blank for automatic behavior. The CLI equivalent for a one-hour ceiling is `ziportal settings --max-seconds 3600`. Run `ziportal settings --max-seconds auto` to clear it. Numeric limits are whole seconds from 1 through 86,400.

The device compares this ceiling with the suite's requested overall budget when present. Otherwise it compares the largest installation, execution or configured preparation and cleanup phase budget. A check with a 2,700-second execution phase and no overall deadline cannot run on a device capped at 1,800 seconds. Another eligible worker can take it. Ordinary npm checks request 900 seconds by default. Fixtures remain available. Review the [phase budgets](runner.md#execution-phases) before extending them.

During a run, **Activity** and `ziportal inspect JOB_ID` can show the phase reported at the latest lease renewal. Short phases can finish between renewals. A lease renewal keeps the attempt active without extending its time budget. `ziportal result JOB_ID --wait 30` waits up to 30 seconds for an answer and leaves the job deadline unchanged. Inspect the accepted result and the exact plan's gate to confirm success.

## Device limits

Testing off, explicit snooze, and an optional unplugged battery threshold are applied before resource sampling. Unknown power readings cannot satisfy a configured battery threshold. Manual, timed and until-plugged choices survive restarts. Settings affect automated checks. Preview and ordinary application use have separate lifecycles.

The desktop uses [Electron's power monitor](https://www.electronjs.org/docs/latest/api/power-monitor) for the AC signal. It requests a battery percentage only on battery with an enabled cutoff and no snooze. The desktop shares the query among workers and views, discards it on sleep, wake and power changes, and rejects a delayed reply. The headless CLI uses the OS probe directly. These paths cache readings for up to five seconds.

The manager and paired activity view read up to 200 recent jobs. A coordinator CLI listing retains full history. Older outstanding jobs still contribute to their own gates and notifications. A paired device can supply a digest of its cached view for job and catalog requests. The coordinator checks the pairing, project and current grant before confirming an unchanged reply. Both sides can still use full v1 responses. See [measurements](measurements.md#history-and-idle-polling).

Auto starts at up to 75% of CPU parallelism and installed or constrained memory. Current load and available memory can reduce admission. Windows samples processor time deltas. Other platforms use one-minute load averages. macOS can count reclaimable pages through Node's available-memory estimate. A limit can reduce immediately and recovery is gradual. This is an admission estimate. It does not enforce a hard runtime memory limit or learn a suite's actual peak usage.

The coordinator accounts for all active claims on a worker. A second transaction reserves the local budget before execution across identities sharing the same companion database. The same exclusive resource identifier serializes checks that use a desktop, port, profile or output directory. An expired reservation stays busy while the owning process is alive, including after sleep. Crashed processes lose their slots after expiry. Device limits cannot coordinate separate application directories, unaffiliated processes or activity outside Ziportal.

The worker checks power, available resources and local settings both before requesting work and after receiving a lease. An orderly shutdown stops claiming work and drains active checks. A requested interruption signals the runner to abort and returns the lease. A short interruption in connectivity can recover on the next renewal. If renewal stalls, the companion signals cancellation at the last confirmed lease deadline, estimated from local request times to avoid depending on synchronized device clocks. Runners must cooperate with cancellation. Network failures use backoff and preserve unsent results. A revoked worker exits the long-running loop.

## Reproduction and evidence

Use the supported Node runtime in a clean checkout.

```sh
npm ci
npm run build:core
node --test "dist/test/queue*.test.js" "dist/test/remote*.test.js" dist/test/runner.test.js
```

The focused suite covers real process restarts against the same temporary SQLite file, competing writers, scoped local and network claims, idempotent completion, interruption, lease expiry, acceptance after a listener restart, one-time pairing, revocation, transport limits, outbox recovery, cross-project budgets, power and snooze controls. An approved script runs in a disposable snapshot through a paired worker using the detected Node installation. Automated platform, load and battery cases use simulated inputs. The network tests run on loopback.

The installed 0.1.2 Windows x64 companion first paired with a Mac over Tailscale for Atlas fixtures only. Both checks targeted the same paired worker and required a Windows x64 desktop. The first stayed pending during a device snooze and completed after resume. The second stayed pending while sharing was stopped on the Mac. The device showed offline after its last heartbeat aged out, reconnected when sharing resumed and completed the queued check. Each job had one completed attempt and one accepted result.

After a new Atlas-only pairing with source access, both devices trusted the pinned sample recipe. The same installed desktop ran `atlas.notes` in a fresh workspace with Node 22 and npm 10. The full Windows plan passed in one attempt and the coordinator published the verified snapshot. A second run of that plan stayed pending with zero attempts while sharing was stopped. It passed in one attempt after the companion reconnected.

An earlier physical fixture run also covered a coordinator process restart. The installed Windows app still needs separate checks for a full quit and relaunch, Wi-Fi changes and OS sleep. The [hardware checklist](hardware-checks.md) separates these exercises from the basic connection test.

## CLI pairing

Run `ziportal serve --worker` in the foreground on the coordinator to run both roles. The default address is loopback on port 45822. For a verified private Tailscale connection, set `--host TAILNET_IP --tailnet` on the coordinator. To use HTTPS instead, configure `--cert CERT_FILE --key KEY_FILE` and connect over the matching trusted HTTPS name. Avoid running the desktop listener and the CLI listener on the same address simultaneously.

In another terminal, run `ziportal -p sample invite` for fixtures or add `--share-source` after reviewing the grant. Use `--also SECOND_PROJECT` to include another selected project. To withdraw an unused invitation, run `ziportal cancel-invite INVITATION_ID`.

On the companion provide the one-time code as `ZIPORTAL_PAIR_CODE` for the pairing command and run `ziportal pair COORDINATOR_URL --name Notebook`. Add `--tailnet` to opt into private tailnet HTTP. Remove the code from the environment afterward. Use `ziportal project list` and `ziportal -p sample rules show` to inspect the catalog. For custom scripts, approve the exact version locally with `ziportal project trust sample --revision VERSION` after review. Then run `ziportal worker --paired` or leave the desktop companion running. A newly paired device defaults to declining remote window requests.

Paired CLI fixture submissions require source access and a synced publication as their source. If a connection drops, the companion keeps the request ID until the coordinator acknowledges it. Replays return the original job ID even after an intervening recipe change. Unsent requests belong to the specific pairing that created them. Dispatch executable project plans from the source coordinator.
