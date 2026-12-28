# Private live preview

Choose the adapter based on which code the preview needs to run. Use Ziportal 0.1.15 or later on each device for native previews.

| Adapter | Where the code comes from | Requirements |
| --- | --- | --- |
| `web` | The coordinator serves a self-contained renderer to a sandboxed Ziportal window on the destination. | A browser-ready `renderer/index.html` or a supported root `index.html`. |
| `electron` | The destination launches its local app using the project's installed Electron. | The JavaScript file named by `main` in `package.json` must already exist. |
| `electron-vite` | The destination builds main and preload in temporary storage and serves the local renderer on loopback. | Installed Electron, Electron Vite 4 and Vite 7. The standard layout has one `electron.vite.config.*` at the checkout root and `out/main/index.js` as the package main entry. |

Both native adapters need the [local Node runtime](runner.md), the project's dependencies and an installed Electron 28 or newer binary for the destination's operating system.

**Native execution runs real project code with the signed-in user's operating system permissions.** This includes build configuration and plugins for Electron Vite. A Sandbox profile is disposable. The app can still access files, credentials and network resources available to you. Only approve a checkout and dependencies you trust.

## Prepare a preview with Codex

With the [Ziportal skill](../README.md#set-up-codex) installed, give this prompt to the agent working in the checkout on the intended device.

```text
Use $ziportal to check live preview for this project on this device.
Identify the session, inspect the entry points and installed dependencies,
and check which adapter fits. Preserve a working setup. Stage a suitable
recommendation if needed and explain any blockers or permissions I should
review. Leave installation, builds, approval and launch to me.
```

The same workflow is available from the CLI. This example checks the selected session and then evaluates Electron Vite.

```sh
ziportal sessions
ziportal preview-check
ziportal preview-check --adapter electron-vite
```

`preview-check` inspects local files without modifying them or running project code. For a suitable candidate, `ziportal preview-setup --adapter electron-vite` stages a recommendation for review on this device. Both commands accept `--session SESSION_ID` and also support `web` and `electron` as adapters. Staging grants no permissions and leaves the checkout untouched. A successful check still needs a launch to confirm runtime behavior.

Read `active`, `ready` and `problem` for the current setup. For the proposed adapter, check `candidate`, `issueForCandidate` and `requiresReview`. A working web preview can coexist with a pending native recommendation.

## Review native access

1. On the destination, open **Overview → Live preview**. Choose **This device** and the intended source session, then **Set up** or **Manage**. Review the local checkout, proposed adapter and prerequisites.
2. Check the code and installed dependencies before enabling native previews. Ziportal skips automatic package installation and npm build scripts. If the app needs a custom build or a generated entry file, prepare it through the project's usual workflow.
3. Enable native execution locally when ready. This permission is separate from test trust. Choose **Sandbox** for a fresh profile and **Start preview**. Check the app window and exercise the part you changed.

Approval belongs to this device, local checkout path and session. Ziportal fingerprints launch metadata including the package manifest, lockfiles, configuration and the main file for plain Electron. Review the setup again when those inputs change. Other local edits can change the code that runs under an existing approval. Close the preview before changing its setup.

For Electron Vite, renderer edits can hot-reload on that device. Stop and start the preview after changing main or preload code. For plain Electron, check that the existing entry file reflects the latest build before relaunching.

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

The `default` profile is local and persistent. The web shell uses a dedicated Ziportal browser profile. Native apps get a separate preview profile per project. The `sandbox` profile uses disposable state. A matching running preview receives focus. Another session sharing the same default profile must wait for it to close or use a sandbox. Testing availability and snooze do not change preview availability.

## Remote control

Pair both desktops with **Share source, checks and previews**. On the companion, review local project trust and turn on **Devices → Allow remote previews** for this project. Keep the desktop running. For a web request the coordinator serves the selected session, including eligible local edits.

For a native request, take these additional steps on the companion.

1. Under **Snapshots → Link checkout**, link the existing local Git clone. Select the project's main source session. Paired native previews support only that session.
2. [Review native access](#review-native-access) on the companion. Separately allow incoming native requests in the preview setup. Both this permission and **Allow remote previews** are required.
3. Compare commits and local edits in **Snapshots → Source and snapshots**. The companion runs its own checkout and installed dependencies. The native request transfers no executable or source code. To see changes from the coordinator, first bring them into that checkout through the project's normal workflow.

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
node --test dist/test/storage-preview.test.js dist/test/preview-host.test.js dist/test/preview-verify.test.js
npm run test:preview
```

The Node tests cover session choices, interrupted launches, authenticated reattachment, private address checks with simulated DNS answers, source isolation, scoped revocation, idle shutdown and actual Vite hot-update messages. The Electron check requires a graphical environment. It opens hidden windows using disposable profiles and two temporary coordinator and companion data directories on loopback. It checks opt-in request handling, failure isolation, one shared window, a state-preserving JS and CSS update, sandbox storage isolation, scoped stop, cleanup, restart and device revocation. Repeat on each target OS and test disconnects and reconnects on the intended private network.

`npm run test:preview` also exercises native CommonJS and ES module entry points. To include real Electron Vite hot updates, install the optional toolchain into a disposable directory and point the test at it. On macOS or Linux, run the following from the repository root.

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund electron-vite@4.0.1 vite@7.3.6
ZIPORTAL_TEST_VITE_DIR="$deps" npm run test:preview
```

Remove the temporary dependency directory after the test. Run `npm run test:desktop` for the CLI suggestion, desktop approval, sandbox launch and renewed review after the launch configuration changes.

## Changing a checkout

`sessions --prefer SESSION_ID` and the desktop source picker share the same per-device preference. A request with an explicit old ID fails after that source is removed. Use `sessions --remove SESSION_ID` to unregister an alternate source without deleting any files. Rebinding the main checkout with `project link NAME --checkout PATH` retires the previous source and invalidates local script trust. Close active previews of that checkout before rebinding.

On a companion with source access, use `ziportal -p sample sessions --requests on` to allow the coordinator to request preview windows for that project, or `--requests off` to decline new remote requests. This setting is local and independent of the test switch. The desktop must be running on the destination.
