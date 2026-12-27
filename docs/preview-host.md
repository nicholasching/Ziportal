# Private live preview

A source session identifies one project, development host, physical checkout and launch configuration. Registrations of the same checkout through a directory alias reuse the session. Separate worktrees, hosts and configurations can be selected explicitly. Checkout paths stay on the source device.

## Use the companion

Select a trusted project in the running desktop companion and open a preview. The CLI can send the same short-lived request. In a development checkout, substitute `node dist/src/cli.js` for `ziportal`.

```sh
ziportal -p sample sessions
ziportal -p sample sessions --add ../sample-feature --name Feature
ziportal -p sample sessions --prefer "$SESSION_ID"
ziportal -p sample preview --session "$SESSION_ID" --profile sandbox
ziportal -p sample preview --session "$SESSION_ID" --profile sandbox --stop
```

A remote preview needs a paired device authorized for source access and an explicitly enabled remote preview destination. Select the destination with `--device` when more than one is eligible. Opening a preview returns a pending request. A sleeping device cannot replay an expired window-open request.

The `default` profile is local and persistent. The generic shell uses a dedicated Ziportal browser profile. `sandbox` uses isolated disposable state. A matching running preview receives focus. Another session sharing the same default profile must wait for it to close or use a sandbox. Testing availability and snooze do not change preview availability.

## Remote control

Use version 0.1.3 or later on both desktops for the single preview button. Choose **Open on** and a profile. The button shows the action available for that particular window, acknowledges successful requests briefly, then offers the next action. A pending request is scoped to one project, destination, session and profile. A receipt alone cannot keep a closed preview marked as running.

Incoming previews require both trust and the local **Allow remote previews** switch in Devices. The desktop reports current windows on its periodic connection check and on remote receipts and final window release. Changes made on the other device can take several seconds to appear. A status report expires after 16 seconds. While status is unknown, the button waits for a fresh report. Local and remote previews continue to use the same profile isolation rules.

## What is served

Prefer a dedicated `renderer/index.html` with browser-ready JavaScript, CSS and local assets. A standalone root `index.html` is supported with a narrower set of web entry files and front-end directories. The [Vite JavaScript API](https://vite.dev/guide/api-javascript.html) transforms the selected renderer and delivers JavaScript and CSS hot updates. Self-accepting JavaScript modules can retain state. Other edits may trigger a page reload.

Ziportal copies eligible regular files into a private temporary renderer directory and mirrors changed files there. The source checkout receives no preview cache. A renderer is bounded to 10,000 files and 128 MiB. HTML entry points, local JS/TS/JSX/TSX modules, CSS, images and fonts are supported. The generic adapter omits project package installation, project Vite and PostCSS configuration, environment files, private data paths, preload code, general filesystem routes and links. Projects that require framework plugins, package imports, native bridges or existing app profiles need a reviewed adapter. Only trust sources whose renderer files are appropriate to share.

## Connection and lifecycle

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

## Changing a checkout

`sessions --prefer SESSION_ID` and the desktop source picker share the same per-device preference. A request with an explicit old ID fails after that source is removed. Use `sessions --remove SESSION_ID` to unregister an alternate source without deleting any files. Rebinding the main checkout with `project link NAME --checkout PATH` retires the previous source and invalidates local script trust. Close active previews of that checkout before rebinding.

On a companion with source access, use `ziportal -p sample sessions --requests on` to allow the coordinator to request preview windows for that project, or `--requests off` to decline new remote requests. This setting is local and independent of the test switch. The desktop must be running on the destination.
