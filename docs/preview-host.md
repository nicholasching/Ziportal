# Private live preview

Choose the adapter based on which code the preview needs to run. Use Ziportal 0.1.16 or later on both desktops for [live Electron Vite source](#share-live-source). Upgrading preserves the existing local native workflow. Sharing source and using an existing application profile each require explicit local review.

| Adapter | Where the code comes from | Requirements |
| --- | --- | --- |
| `web` | The coordinator serves a self-contained renderer to a sandboxed Ziportal window on the destination. | A browser-ready `renderer/index.html` or a supported root `index.html`. |
| `electron` | The destination launches its local app using the project's installed Electron. | The JavaScript file named by `main` in `package.json` must already exist. |
| `electron-vite` | The destination builds main and preload in temporary storage. It serves its own renderer locally or, with both devices opted in, uses the coordinator's source and Vite server. | Installed Electron, Electron Vite 4 and Vite 7. The standard layout has one `electron.vite.config.*` at the checkout root and `out/main/index.js` as the package main entry. |

Both native adapters need the [local Node runtime](runner.md), the project's dependencies and an installed Electron 28 or newer binary for the destination's operating system.

**By default, native execution runs real project code with the signed-in user’s operating system permissions.** This includes build configuration and plugins for Electron Vite. A Sandbox profile is disposable. The app can still access files, credentials and network resources available to you. Only approve a checkout and dependencies you trust.

## Prepare a preview with Codex

With the [Ziportal skill](../README.md#set-up-codex) installed, give this prompt to the agent working in the checkout on the intended device.

```text
Use $ziportal to check live preview for this project on this device.
Identify the session, inspect the entry points and installed dependencies,
and check which adapter fits. Preserve a working setup. Stage a suitable
recommendation if needed. For Electron Vite, check whether live source is
enabled here and explain whose changes would run on each device. List any
blockers and local reviews. Leave installation, builds, permissions,
profile selection and launch to me.
```

The same workflow is available from the CLI. This example checks the selected session and then evaluates Electron Vite.

```sh
ziportal sessions
ziportal preview-check
ziportal preview-check --adapter electron-vite
```

`preview-check` inspects local files without modifying them or running project code. For a suitable candidate, `ziportal preview-setup --adapter electron-vite` stages a recommendation for review on this device. Both commands accept `--session SESSION_ID` and also support `web` and `electron` as adapters. Staging grants no permissions and leaves the checkout untouched. A successful check still needs a launch to confirm runtime behavior.

Read `active`, `ready` and `problem` for the current setup. For the proposed adapter, check `candidate`, `issueForCandidate` and `requiresReview`. A working web preview can coexist with a pending native recommendation.

For Electron Vite, `live` describes this device's choice. On a coordinator it means sharing is enabled for this session. On a companion it means the app expects the coordinator's source. Check each device separately. Local readiness cannot verify the other checkout, consent or connection. The CLI cannot grant native or live source access.

## Review native access

1. On the destination, open **Overview → Live preview**. Choose **This device** and the intended source session, then **Set up**, **Manage** or **Review setup**. Review the local checkout, proposed adapter and prerequisites.
2. Check the code and installed dependencies before enabling native previews. Ziportal skips automatic package installation and npm build scripts. If the app needs a custom build or a generated entry file, prepare it through the project's usual workflow.
3. Enable native execution locally when ready. This permission is separate from test trust. Choose **Sandbox** for a fresh profile and **Start preview**. Check the app window and exercise the part you changed.

Click outside **Preview setup** or choose **Cancel** to discard changes. While a save is in progress, wait for it to finish.

For a native start, Ziportal waits for the app to show a loaded window on a display. Electron Vite also has to load the expected renderer. An invisible background page by itself cannot complete startup. If the request times out, check that the app calls `show()` after creating a hidden window and that its saved position is on a connected display. A running preview can still be minimized or covered later.

### Persistent preview trust

**Trust future launch changes** is selected for a new native setup. Leave it selected only if you trust future code, plugins and dependencies. After you save, changes to the package manifest, lockfiles, build configuration and entry point can run without another review. Default may use existing app data. The option grants no additional source, remote control or test permissions.

After upgrading an existing setup, stop its preview and open **This device → Manage** on each device. Check **Trust future launch changes** and save to opt in. If you use an existing profile, review the data warning. Clear the checkbox and save to pin the current launch files again. Changes during review require reopening setup before saving. Other source edits can run under either mode.

Approval belongs to the project, this device, source session, pairing, physical checkout and adapter. A replacement checkout or existing profile directory needs a new review, even at the same path. To withdraw native approval, choose **Web → Use web viewer**. Withdrawing project trust or disconnecting a companion clears its local grant.

Check `persistent`, `ready`, `problem` and `requiresReview` in `ziportal preview-check`. Missing or unsupported tools can still block startup. Repair them and recheck. An approved checkout with compatible tools can resume without a new prompt.

With local Electron Vite, renderer edits can hot-reload on that device. Stop and start the preview after changing main or preload code. For plain Electron, check that the existing entry file reflects the latest build before relaunching.

## Share live source

Use this option when you want edits on the coordinator to appear in the native app on the companion. For example, edit on a Mac and run the Windows build of Electron on a PC. Without this option, a native preview on Windows uses the Windows checkout, including its own local edits.

1. Pair with **Share source, checks and previews** and review project trust on both devices. On the companion, link its existing Git clone under **Snapshots → Link checkout**. Select the main source session on both devices. For an alternate worktree, first enable sharing on that specific coordinator session, refresh projects and review it separately on the companion. Alternate native sessions require live source.
2. Check the installed dependencies on each device. The root package metadata, Electron Vite configuration and lockfiles must match. Differences in the package’s npm scripts between computers are fine. Each device still pins its full local package file for review. Ziportal treats CRLF and LF alike for this cross-device text comparison. Binary lockfiles must match exactly.
3. On the coordinator, open [native setup](#review-native-access) for **This device** and choose **Electron Vite**. Review the files and plugins first. **Share live source with paired devices** lets every paired device with source access to this project start Vite on the coordinator and receive eligible source. If needed, review new files and select **Include eligible new files outside Git tracking**. Confirm with **Enable native preview**.
4. On the companion, review **Electron Vite** under **This device**. Choose **Run live source from the coordinator** and **Enable native preview**. This allows current and future eligible edits from that coordinator to run here with your permissions.
5. Keep both desktops connected. Start **Sandbox** on the companion. Look for **Live source** and try a small renderer edit on the coordinator. Starting here works with incoming requests turned off. To start from the coordinator, also [allow remote control](#remote-control).

The **Live source** badge identifies the active mode. Its short ID identifies the mirrored source revision. It can change without a Git commit. The selected directory determines whose saved edits appear, even if another checkout uses the same branch.

The coordinator shares the **whole eligible source tree**, including uncommitted edits to tracked files. The optional new-file setting respects Git ignores. Outside Git, Ziportal considers all eligible files. [Source exclusions and approved file fingerprints](storage.md#source-allowlist) apply. Keep personal data and secrets out of eligible files. Filters cannot detect every secret. Installed dependencies and `.env` files are excluded. Links can block capture. Limits are 10,000 files, 128 MiB total, 16 MiB per file and 4 MiB for the file manifest.

Each device creates a private temporary copy and links it to its own installed `node_modules` using a junction on Windows. Updates change the temporary copies and leave the companion's checkout and offline snapshot alone. The coordinator runs the project's Vite renderer behind an authenticated gateway. The companion uses a separate local credential for the renderer and builds main and preload locally. Ziportal skips automatic installs and npm build scripts.

Renderer changes use Vite hot updates or a page reload. For other eligible edits, the destination rebuilds the Electron main and preload code while the current window stays open. If the emitted file names and contents and `package.json` are unchanged, Ziportal keeps the window and its state. For example, editing a progress note normally leaves the app open. Editing that same note when the main process bundles its contents can restart the app. If your app reads an unbundled file only at startup, stop and start the preview to reread it.

**Save work before changing the native build or `package.json`.** A restart can discard unsaved state. During a restart, the session keeps its profile and the destination shows **Restarting…** until the replacement window is visible. You can still stop the preview. An npm script edit can restart the native app while persistent trust keeps the link authorized. A change to dependencies, entry points, lockfiles or Electron Vite configuration can stop streaming. Align both checkouts and their installed dependencies, then restart. A persistent approval survives compatible launch changes. A pinned approval needs review on each changed device. To return to the companion's checkout, close the preview and clear **Run live source from the coordinator** there. Clear **Share live source with paired devices** separately on the coordinator to stop sharing.

The **Live source** badge shows the first eight characters of the applied source snapshot while a live preview is running. This identifies the mirrored files, including eligible local edits. The Git commit alone cannot identify these changes. A brief transfer interruption is retried. If the connection or authorization is lost, the preview stops. Check device status, resolve any changes and start it again.

## Sandbox controls

There are separate controls for application state and operating system access.

- **Sandbox** creates a disposable data directory. For native Electron, Ziportal initially limits the default browser session to the preview server for HTTP and WebSocket requests and denies downloads and permission prompts. Project code can replace handlers, create other sessions or use native networking. A disposable profile alone cannot prevent access to personal files or analytics.
- **Require OS isolation for Sandbox** appears in native setup only on devices that can enforce it. If a saved requirement becomes unavailable, Sandbox stays blocked. To explicitly switch to a disposable profile without OS isolation, choose **Remove requirement** and save. **Default** is outside this requirement and should only be used for a trusted app.
- On a supported Mac, the local probe checks the sandbox launcher and file access. It restricts each native launch and child process to project and tool reads, temporary writes and either offline access for plain Electron or local TCP for Electron Vite. Local TCP can reach other services on this computer. File metadata and system libraries are visible. Desktop services, SDKs and plugins may be unavailable. Test compatibility using synthetic data first.
- On a sharing device this option also restricts the shared Vite server for every recipient. Windows hosts need a working Microsoft MXC process container for that server. A recipient requiring OS isolation refuses a live server without matching enforcement. An unrestricted recipient still runs native code under its own account. Linux currently declines required OS isolation. There is no automatic fallback or machine-wide setting change.
- For automated checks, declare [execution isolation](runner.md#restricted-execution) in each relevant suite. Testing and preview settings are independent.

### Windows Sandbox

Native Windows preview isolation needs a supported Windows 11 Pro, Enterprise or Education device with [Windows Sandbox](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/) already enabled and a working [wsb command](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli). Run `wsb list` in the same account to check the CLI. Windows Home lacks this VM feature. Ziportal never enables Windows features, changes firewall rules or reboots the device.

1. On a supported device, open **Overview → Live preview → This device → Manage**. Select the native adapter, choose **Require OS isolation for Sandbox** and save. A running preview must be stopped before updating its settings.
2. For a live link, require isolation on the coordinator too. Enable the reviewed live source on both ends. Keep remote starts limited to Sandbox. Default stays outside these restrictions.
3. Choose **Sandbox → Start preview**. Expect a separate Windows desktop. The VM gets one read-only folder containing a disposable project copy, Node and launch files. Ziportal disables VM networking, clipboard, printer, camera, microphone and virtual GPU sharing. It starts Electron with its normal renderer protection and waits for the application to present a loaded window. Stop closes only that preview’s VM.
4. With live source, the Windows host applies verified changes to the staged copy. Vite runs inside the guest and can reload renderer changes locally. Main and preload changes restart Electron. The guest receives no pairing or relay credentials. A standalone local VM preview takes a copy at launch. Restart it for new local edits. Allow extra disk space and time to copy dependencies. Linked or multiply linked files in the staged tree are unsupported.

Use `node scripts/check-windows-isolation.mjs` from a built checkout for a disposable smoke test. On an unsupported host it checks launch refusal. A successful refusal does not validate the VM. Verify a visible window on a supported host before relying on this experimental path.

## Use the companion

A source session identifies a project, development host, physical checkout and launch configuration. Directory aliases of the same checkout reuse its session. Choose separate worktrees and configurations explicitly. Checkout paths stay on the source device.

Select a trusted project in the running desktop companion. The CLI can send the same short-lived request. From a built Ziportal checkout, substitute `node dist/src/cli.js` for `ziportal`. For an alternate source, add the checkout first and use its ID in place of `$SESSION_ID`.

```sh
ziportal -p sample sessions
ziportal -p sample sessions --add ../sample-feature --name Feature
ziportal -p sample sessions --prefer "$SESSION_ID"
ziportal -p sample preview --session "$SESSION_ID" --profile sandbox
ziportal -p sample preview-status REQUEST_ID
ziportal -p sample preview --session "$SESSION_ID" --profile sandbox --stop
```

Opening a preview returns a pending request. Check the returned request ID with `preview-status`. A sleeping device cannot replay an expired window-open request.

## Choose a profile

**Sandbox** uses disposable state. **Default** persists on the destination. The web shell uses a dedicated Ziportal browser profile and native apps normally get separate preview data per project. A matching running preview receives focus. Another session sharing the same default profile must wait for it to close or use Sandbox. Testing availability and snooze do not change preview availability.

Only use an existing Electron user data folder if the app enforces a single instance. **Preview code, including future live edits, can modify real data.** Close the app and preview first. Back up important data. On the destination, open native setup, go to **Default profile**, select **Choose existing profile** and choose the app's existing Electron user data folder. Review the path and confirm the warning in that section each time you save with existing data selected. Separate preview data needs no acknowledgment.

With this choice, start **Default** on the destination itself. Remote starts and stops of this profile are blocked. Sandbox and automated checks never use the selected folder as their profile. To switch back, close the preview, select **Use separate preview data** and save the setup.

## Remote control

Pair both desktops with **Share source, checks and previews**. On the companion, review local project trust and turn on **Devices → Allow remote previews** for this project. Keep the desktop running. For a web request the coordinator serves the selected session, including eligible local edits.

For a native request, take these additional steps on the companion.

1. Under **Snapshots → Link checkout**, link the existing local Git clone. Select the main source session for local native mode or an individually approved session for live source.
2. [Review native access](#review-native-access) on the companion. Select **Allow the coordinator to start this preview remotely** in preview setup. Both this permission and **Allow remote previews** are required. Leave **Limit remote controls to Sandbox** checked to reserve Default for local use. Selecting an existing profile enforces that restriction.
3. Check the source choice. With [live source](#share-live-source) enabled on both devices, the companion runs the coordinator's eligible edits. Otherwise, leave live source off on the companion and compare its commits and edits under **Snapshots → Source and snapshots**. Choose **Sandbox** if Default uses an existing app profile.

On the coordinator, choose **Open on** and a profile, or use the CLI. Match the destination's active adapter. For remote native requests, include `--native` on both start and stop. Omit it for a coordinator-served web preview.

```sh
ziportal -p sample preview --device DEVICE_ID --session MAIN_SESSION_ID --native --profile sandbox
ziportal -p sample preview-status REQUEST_ID
ziportal -p sample preview --device DEVICE_ID --session MAIN_SESSION_ID --native --profile sandbox --stop
```

The button shows the action available for the selected window. The desktop reports current windows on its periodic connection check, on remote receipts and on final window release. Changes can take several seconds to appear. A status report expires after 16 seconds. While status is unknown, the button waits for a fresh report.

## What the web adapter serves

Prefer a dedicated `renderer/index.html` with browser-ready JavaScript, CSS and local assets. A standalone root `index.html` is supported with a narrower set of web entry files and front-end directories. The [Vite JavaScript API](https://vite.dev/guide/api-javascript.html) transforms the selected renderer and delivers JavaScript and CSS hot updates. Self-accepting JavaScript modules can retain state. Other edits may trigger a page reload.

Ziportal copies eligible regular files into a private temporary renderer directory and mirrors changed files there. The source checkout receives no preview cache. A renderer is bounded to 10,000 files and 128 MiB. HTML entry points, local JS/TS/JSX/TSX modules, CSS, images and fonts are supported. The generic adapter omits project package installation, project Vite and PostCSS configuration, environment files, private data paths, preload code, general filesystem routes and links. Projects that require framework plugins, package imports, native bridges or existing app profiles need a reviewed adapter. Only trust sources whose renderer files are appropriate to share.

## Web connection and lifecycle

The host listens on loopback by default. To pair over a private network, explicitly use the machine's literal Tailscale interface address. The address check does not establish VPN connectivity. The HTTP and WebSocket endpoints rely on that private transport. Do not forward them to a public network.

The companion accepts a preview on the paired coordinator's literal IP. For an HTTPS coordinator named under `*.ts.net`, the [system resolver](https://nodejs.org/api/dns.html#dnslookuphostname-options-callback) must confirm the exact advertised tailnet IP and return only tailnet addresses. Check [MagicDNS](https://tailscale.com/docs/features/magicdns) if the lookup fails. Preview URLs always use literal IPs. The preview partition uses a direct connection and restricts requests to the confirmed origin.

The authenticated coordinator issues a per-device, per-session bearer grant. The Electron main process supplies it through the `X-Ziportal-Preview` header for that exact HTTP origin and its WebSocket counterpart. It does not appear in the preview URL or renderer code. The [Vite server settings](https://vite.dev/config/server-options.html) use an unbound upgrade handler behind the authenticated gateway. The Vite client's own hot-reload token is separate from the device credential. Filesystem endpoints, arbitrary query transformations and cross-origin requests are denied.

The hot-update channel is one-way. It carries updates and reload notifications with local filesystem paths and compiler diagnostics removed. A disconnected device without an active hot-update channel loses its grant after 30 seconds of inactivity. Revoking a grant drops its active sockets immediately. The final release starts a 1.5-second grace interval for a compatible shell restart. Afterward the watcher, listener and temporary renderer are removed.

The host remembers the session's previous port in private application data. Reopening a listener always issues fresh credentials and tries to preserve the origin. If another app has taken that port, Ziportal leaves it alone and uses a fresh one. Browser storage keyed by origin can differ after a port change.

The registry records a private instance receipt. The adapter checks ownership before focusing or stopping a window and never kills an unrelated application. An uncertain stop retains the writer reservation. On restart, reconciliation releases only confirmed exits. An adapter must clean up partial starts and verify source trust, shell compatibility, frame permissions and availability of an external application profile before using it.

## Reproduce

```sh
npm run build:core
node --test dist/test/storage-preview.test.js dist/test/preview-host.test.js dist/test/preview-verify.test.js dist/test/preview-mirror.test.js
npm run test:preview
```

The Node tests cover session choices, interrupted launches, authenticated reattachment, private address checks with simulated DNS answers, source isolation, scoped revocation, idle shutdown and actual Vite hot-update messages. Mirror tests check source filtering, file integrity, launch metadata and which changes trigger a rebuild. The Electron check requires a graphical environment. It opens hidden windows using disposable profiles and two temporary coordinator and companion data directories on loopback. It checks opt-in request handling, failure isolation, one shared window, a state-preserving JS and CSS update, sandbox storage isolation, scoped stop, cleanup, restart and device revocation. Repeat on each target OS and test disconnects and reconnects on the intended private network.

`npm run test:preview` also exercises native CommonJS and ES module entry points. Small disposable app windows appear briefly. The test holds a loaded page hidden until explicitly revealed and verifies that a later focus request leaves a separate background window hidden. To include real Electron Vite hot updates, install the optional toolchain into a disposable directory and point the test at it. On macOS or Linux, run the following from the repository root.

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund electron-vite@4.0.1 vite@7.3.6
ZIPORTAL_TEST_VITE_DIR="$deps" npm run test:preview
```

The paired fixture checks the initial renderer, in-place hot update, a progress note sync without a restart, the restart indicator on a preload change, unchanged destination files, grant revocation and profile cleanup. On a supporting Mac, set ZIPORTAL_TEST_STRICT_HOST=1 too to run the shared Vite server with OS restrictions. Remove the temporary dependency directory after the test. Run `npm run test:desktop` for the CLI suggestion, desktop approval, sandbox launch, persistence through an entry edit and renewed review after opting out.

## Changing a checkout

`sessions --prefer SESSION_ID` and the desktop source picker share the same per-device preference. A request with an explicit old ID fails after that source is removed. Use `sessions --remove SESSION_ID` to unregister an alternate source without deleting any files. Rebinding the main checkout with `project link NAME --checkout PATH` retires the previous source and invalidates local script trust. Close active previews of that checkout before rebinding.

On a companion with source access, use `ziportal -p sample sessions --requests on` to allow the coordinator to request preview windows for that project, or `--requests off` to decline new remote requests. This setting is local and independent of the test switch. The desktop must be running on the destination.
