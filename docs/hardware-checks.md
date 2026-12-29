# Physical device checks

## Connect a Windows desktop to a Mac

1. Verify the [Windows x64 installer](packaging.md) against the checksum from the build machine. Install it for the current user and open Ziportal. A second launch should bring the first window forward.
2. On the Mac, select Atlas and open **Devices**. Check **Use Tailscale**, leave **Share source, checks and previews** off and choose **Create pairing code**. Confirm the displayed address belongs to the Mac on your tailnet.
3. On Windows, open **Devices → Join a coordinator**. Enter the URL, single-use code and a recognizable computer name. Choose **Pair device** within five minutes. Leave the desktop app running. The Windows CLI is optional.
4. On the Mac, confirm that the new device appears online. To test that exact desktop, run the following on the Mac with the CLI installed. Substitute its ID from the first command and the job ID from the second.

```sh
ziportal -p Atlas devices
ziportal -p Atlas submit fixture.pass --target windows --arch x64 --desktop --device WORKER_ID
ziportal -p Atlas result JOB_ID --wait 30
ziportal -p Atlas inspect JOB_ID
```

Check for a passed result from the selected worker with `windows`, `x64` and `desktop: true`. A normal run has one completed attempt. This confirms that the desktop can receive and answer a job. It does not run an Atlas script or send the checkout. The Mac CLI captures a local snapshot, so it needs access to the enrolled folder.

The Mac remembers the sharing address. The Windows app reconnects when reopened. Use **Devices → Revoke** on the Mac to withdraw that device's access, or **Stop sharing** to pause all connections.

## Run Atlas on the Windows companion

Use the bundled [Atlas example](../examples/README.md) and review its source, including the tests and their imports. These commands assume the CLI on both devices, the desktop apps running and a project named `Atlas`. Substitute the IDs returned by your own devices.

1. On the Mac, compare `ziportal -p Atlas rules inventory` with [the sample policy](../examples/atlas-policy.json). If Atlas still uses the fixture policy, run `ziportal -p Atlas rules propose examples/atlas-policy.json` from this repository. Check the examples and the pinned `test` script before running `ziportal -p Atlas rules approve PROPOSAL_ID` and `ziportal project trust Atlas --revision REVISION`.
2. Create a new pairing code for Atlas with **Share source, checks and previews** enabled. A fixture grant cannot run project scripts. If replacing an Atlas-only fixture pairing, disconnect the companion, pair again and revoke the old device entry on the Mac. Check for other projects before disconnecting a shared companion.
3. On Windows, review `ziportal -p Atlas rules show` and trust that same revision with `ziportal project trust Atlas --revision REVISION`. To allow the Mac to request previews for Atlas, run `ziportal -p Atlas sessions --requests on`. Use `off` to withdraw permission.
4. On the Mac, get the new device ID and the main source session ID. Inspect the plan before dispatch. Use the plan and job IDs returned by **the run** when checking results.

```sh
ziportal -p Atlas devices
ziportal -p Atlas sessions
ziportal -p Atlas plan --milestone full --target windows --arch x64 --desktop --device WORKER_ID
ziportal -p Atlas plan --milestone full --target windows --arch x64 --desktop --device WORKER_ID --run
ziportal -p Atlas result JOB_ID --wait 30
ziportal -p Atlas inspect JOB_ID
ziportal -p Atlas gate PLAN_ID
```

Confirm the installed Windows desktop ran `atlas.notes` for the intended snapshot. Publish only after the gate reports `verified: true`.

```sh
ziportal -p Atlas publish reviewed --plan PLAN_ID
ziportal -p Atlas preview windows --device WORKER_ID --session SESSION_ID --profile sandbox
ziportal -p Atlas preview-status OPEN_REQUEST_ID
```

When the request reports `done`, search for `books` on Windows. “Books for the cabin” should be the only match. Clear search and add a temporary sixth note. Stop the preview from the Mac and check the receipt.

```sh
ziportal -p Atlas preview windows --device WORKER_ID --session SESSION_ID --profile sandbox --stop
ziportal -p Atlas preview-status STOP_REQUEST_ID
```

Reopening a sandbox should show the five starter notes. To try a live edit, register a disposable second checkout under **Settings → Preview sources**, explicitly select its session and change a heading in its renderer. Confirm the change appears without a manual refresh. Stop the sandbox and unregister the temporary source.

On Windows, link a new empty [snapshot folder](storage.md) outside Git. Use **Sync verified**, then compare `ziportal -p Atlas snapshot` with the exact ID in the passed job. If no other work uses the coordinator, temporarily choose **Stop sharing** on the Mac. Run `npm.cmd test` and `npm.cmd run dev` in the synced folder. Open the printed loopback address, check the notebook and type `q` in the terminal to stop the server. Resume sharing on the Mac and verify the same companion reconnects. Snapshots carry source and starter notes. Personal notebook edits stay in the local browser profile.

To check active-use protection, run `npm.cmd run dev` again while connected. In a second terminal run `ziportal -p Atlas --json sync`. It should ask you to close the running application. Stop Atlas with `q` and retry the sync. With the same publication and toolchain, `changedFiles`, `removedFiles` and `writtenBytes` should all be zero.

## Check live Electron Vite across two devices

Use a disposable project and synthetic data on a private connection. Never select an existing application profile for this test.

1. Start with matching launch metadata and platform-native dependencies. Give the companion a different tracked renderer value. Follow [Share live source](preview-host.md#share-live-source). Confirm which file exclusions and network restrictions apply.
2. Enable Sandbox-only remote control and start Sandbox from the coordinator. Check that a visible app window appears on the companion and shows the coordinator’s renderer value. Verify the native bridge works. Leave background helper windows hidden. Verify the source revision on both devices.
3. Change a tracked renderer module that accepts hot updates. Confirm the edit appears without losing state. Save an unrelated tracked progress note. Verify the live source revision advances and the same window keeps its state. Change the preload output next. Check for **Restarting…** followed by the live source revision once the new window appears. Verify the companion checkout still has its original value.
4. With **Trust future launch changes** enabled on both ends, edit only a package script. Confirm the preview retains its disposable profile and neither device needs approval. Change a lockfile on one side and verify incompatible launch inputs block streaming. Align both sides and restart. With the option off, changing a launch file must require approval. Withdraw access and check for shutdown and cleanup.
5. Compare each worker’s advertised isolation with its actual permissions through synthetic fixtures. Require isolation on an unsupported worker and check for a blocked launch or a pending check without an attempt.

## Extended hardware checklist

Use a disposable source and separate application data on each device. Do not run power, network or shutdown tests while another task depends on the machine. Keep all results private.

1. **Prepare** · Build or verify the checksums of the [local packages](packaging.md). On Windows sign in to a test session, verify the per-user install location and select **Settings** to check the detected external Node and npm versions. Leave unrelated applications and checkouts alone. Use a temporary `ZIPORTAL_HOME` for the entire exercise.
2. **Review the desktop** · Try the first-run screen and create Atlas on the coordinator. Verify tray open, outside click, Escape, manager close, reopen, quit and a second launch. Inspect light and dark mode, 100%, 125%, 150% and a second display. Use the keyboard and a screen reader. Check focus, disabled actions, truncated titles, alert text, contrast and reduced motion.
3. **Pair for fixtures** · Confirm Tailscale connectivity and the exact private address. Use a one-time code for Atlas only. Attempt to reuse it and verify rejection. Snooze the Windows worker. Submit `ziportal -p Atlas submit fixture.pass --target windows` on the coordinator. Record the job ID. Restart the coordinator on the same home and address. The job should have zero attempts until resume, then one accepted outcome.
4. **Reconnect** · In a dedicated test window, switch networks and suspend and resume the worker. Check that pending work remains pending during the outage. For a longer approved check, interrupt a connection during a lease. The outcome should remain unique even if a retry runs. Verify stale and expired events cannot take credit. A preview request older than 30 seconds must not open a new window.
5. **Test availability** · Try the testing switch, each snooze choice and an unplugged battery cutoff. Confirm manual preview and ordinary local use still work. Leave an active test to finish once, then deliberately interrupt a disposable one. Check that unrelated processes stay open.
6. **Approve one script** · Revoke the original grant. Disconnect the companion and pair again with explicit source access. Compare the sample recipe and grant local trust. Submit a plan targeting Windows and inspect the accepted environment, toolchain, snapshot, suite and attempt in Activity.
7. **Preview** · Choose a named checkout and sandbox. Verify one local window, live renderer updates, a second distinct checkout, default-profile writer exclusion, focus and stop. Revoke access during preview. Confirm the remote preview closes and unrelated windows remain open.
8. **Sync and recover** · Publish a verified Atlas plan, link a new empty directory outside Git and sync. Run `npm run dev` from that directory with the coordinator offline. Verify active-use deferral, a local edit conflict, a locked file, retry, recovery and rollback using disposable source. Recheck that profile data and the original Git checkout remain unchanged.
9. **Clean up** · Revoke test grants on the coordinator, disconnect the companion and stop sharing. Quit test instances. Remove only the test folders you created after confirming their contents. Verify that a per-user uninstall leaves project files and managed copies in place. Keep any further live chat experiment separate and explicitly authorized.
