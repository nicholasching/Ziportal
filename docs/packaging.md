# Desktop packaging

Build the desktop targets from a clean checkout using the repository's Node version and npm. The first build needs network access for npm packages, Electron archives and packaging tools.

```sh
npm ci
npm run package:mac
npm run package:windows
```

Run the macOS build on a Mac. A Windows x64 installer can be built on Windows or macOS. Both commands compile the desktop and renderer before packaging. The Mac target follows the build host's architecture by default. The Windows target defaults to x64.

| Example | Output under `release/` |
| --- | --- |
| `npm run package:mac -- --arch=arm64` | `Ziportal-<version>-mac-arm64.zip` |
| `npm run package:windows` | `Ziportal-<version>-windows-x64.exe` |
| `npm run package:mac -- --dir` on Apple Silicon | `mac-arm64/Ziportal.app` |
| `npm run package:windows -- --dir` | `win-unpacked/Ziportal.exe` and its resources |

Both commands accept `--arch=x64` or `--arch=arm64`. The `--dir` option stops after assembling the app directory. Keep every file together when using a Windows unpacked directory.

## How the build works

1. `scripts/package.mjs` creates a temporary project with the compiled application, renderer assets, icons and a copy of the npm lockfile. Tests, source maps, local state and the development dependency tree stay out of the staging copy.
2. A separate `npm ci` selects the target OS and CPU, includes optional dependencies and disables install scripts. This supplies native Rolldown and Lightning CSS packages for Vite on the destination OS, even during a cross-build. Native code is unpacked beside `app.asar`. A post-pack check verifies both native modules, the desktop entry point, UI entry point and Vite package.
3. Windows builds stage only the architecture-specific `wxc-exec.exe` launcher and MIT license from `@microsoft/mxc-sdk@1.3.0`. The build checks the SDK archive digest and the launcher digest. Desktop and CLI verify the launcher before use. A first Windows build requires npm registry access or a populated npm cache. No runtime SDK download is required.
4. Electron Builder uses the pinned Electron version and a unified NSIS compiler bundle compatible with Apple Silicon. The Windows installer defaults to the current user. The build retains application icon and version resources and disables signing, notarization and publication. There is no automatic installation.
5. The helper writes a SHA-256 checksum for the ZIP or installer and removes its staging project. Build output may also contain debug metadata, block maps and unpacked apps. Keep these in the ignored output directory.

To check the local artifacts on macOS, run the following in the release directory.

```sh
shasum -a 256 -c *.sha256
unzip -tq Ziportal-*-mac-*.zip
```

On Windows, compare the hash with its sibling `.sha256` file.

```powershell
Get-FileHash .\Ziportal-*-windows-*.exe -Algorithm SHA256
Get-Content .\Ziportal-*-windows-*.exe.sha256
```

A matching checksum helps detect file changes. These are unsigned development builds. Use a trusted build source. Public distribution still requires release signing, installer review and platform-specific validation.

## Validation scope

The complete macOS arm64 application passed the desktop checks and a two-companion workflow using disposable profiles. It created the bundled example, ran an approved script, activated a verified snapshot and opened a remote sandbox preview using the packaged Vite runtime.

The 0.1.2 Windows x64 NSIS installer was built on macOS. Its byte count and SHA-256 matched on a physical Windows laptop. The per-user installation succeeded, the installed executable reported the expected version and the first launch opened a responsive window. A second launch returned focus to the existing window and exited. See the [Windows connection and verification steps](hardware-checks.md) to test a specific desktop.

The installed Windows desktop ran the pinned Atlas test twice over Tailscale, including a run queued during a coordinator outage. It opened and closed sandbox previews from two Mac checkouts and applied a live JavaScript edit. The Windows CLI activated the verified offline copy and checked active-use protection in the [Atlas workflow](hardware-checks.md#run-atlas-on-the-windows-companion). The outage paused only Ziportal sharing. Both machines kept their network connections.

Mac arm64 and Windows x64 desktops were also updated in place to 0.1.7. Both retained the existing pairing, source permissions and verified Atlas snapshot. The installed Windows app passed the pinned check on its first attempt. The Mac observed the picker reconnect without navigation, opened and stopped a Windows sandbox with one button, and saw confirmation inside that button. Both desktops showed the other computer in Devices and displayed Hybrid check cards.

Both desktops retained their pairing and Hybrid preference after the 0.1.8 update. The Windows desktop passed the pinned Atlas check on the original snapshot in one attempt. The Git viewer used separate temporary checkouts for the screenshots. The installed Atlas example remained a plain folder.

A physical Windows x64 laptop upgraded to 0.1.9 and reconnected to the 0.1.8 Mac coordinator. The Windows CLI and hook used a dedicated Node installation. The desktop worker retained its own Node version. Git status and filter protections were tested against disposable repositories, including an immediate retry after a failed read.

The 0.1.10 Mac arm64 and Windows x64 CLI packages each passed 23 checks covering Git, Codex installation, source review and transfer. The packaged Mac desktop also passed an isolated two-window workflow that added a source exception to a pending proposal, transferred only the reviewed file among the excluded candidates, synced a verified snapshot and compared two Git checkouts before and after a branch change.

The 0.1.11 update retained both project pairings and trust settings on Mac arm64 and Windows x64. Both CLI packages passed the same 23 checks. The packaged Mac workflow verified that the comparison sits below the full-width device rows and shows matching and diverged checkouts.

The 0.1.12 CLI packages passed 31 isolated checks on Mac arm64 and Windows x64, including device name changes across projects, offline use and rejected updates. Two instances of the packaged Mac desktop verified a rename in each direction with temporary data, including a companion restart and a live preview target selection.

The 0.1.13 CLI packages passed 33 isolated checks on Mac arm64 and Windows x64, including simultaneous checks and retries. The packaged Mac app verified the access review card and the Snapshots animation with two temporary profiles. Desktop tests measured the alignment of live Activity bars and connectors across consecutive frames.

The 0.1.14 builds passed 46 isolated checks on Mac arm64 and Windows x64, including device-specific queue counts, icon rendering, Admin approval, demotion and rollback. The Mac desktop tests checked the native menu bar title, a memory hold across two projects and approval from a paired app using disposable profiles.

The 0.1.15 CLI packages passed 68 isolated tests on both Mac arm64 and Windows x64. The packaged Mac app passed verification plan inspection and execution, local tray activity, native preview approval and setup changes, and a two-profile pairing round trip. A separate loopback check confirmed that the companion declined an unapproved incoming native launch and accepted start and stop after opt-in. These checks used disposable projects.

For 0.1.16, all four package checksums matched. The staged CLI passed 97 applicable checks on each platform. A separate opt-in native compilation check ran on the Mac. The installed Windows app loaded a synthetic Electron Vite renderer from a Mac coordinator over a private connection. That fixture deliberately kept its window hidden and could not verify visible startup. The renderer updated without losing state, a preload edit restarted the app, the destination checkout stayed unchanged and revocation removed the temporary profile. No personal profile was used.

For 0.1.17, changing only the Electron child's `windowsHide` flag on Windows changed the result of both Electron's `isVisible()` and Windows' `IsWindowVisible()` after the app called `show()`. Both reported hidden with the flag on and visible with it off. The new runtime tests passed on Windows and macOS with disposable profiles. The staged CLI passed 97 applicable checks on each platform. The packaged Mac app also passed setup, backdrop cancellation, verification and pairing checks.

## Command-line archive

`npm run package:cli` stages the runtime using the lockfile, bundles its dependencies, verifies the target-specific binaries and installs the result into a disposable prefix in offline mode. It runs the restart demo against that installation. The archive requires Node and npm on the destination. It has no Electron dependency, post-install script or registry publication.

On an Apple silicon Mac with a user-owned npm prefix, install the local file from the repository root.

```sh
npm run package:cli
npm install --global --offline --ignore-scripts --no-fund --no-audit ./release/ziportal-0.1.22-cli-darwin-arm64.tgz
ziportal --version
```

For an Intel Mac use the corresponding x64 file. With a Node version manager the command belongs to the selected Node installation. Use `npm prefix --global` to locate it. Use `npm uninstall --global ziportal` in the same installation to remove the CLI. No elevation is needed with a user-owned prefix.

`npm run package:cli:windows` produces the Windows x64 CLI even on a Mac. A cross-build checks the archive's native dependencies but cannot execute the Windows program. In PowerShell on the target, use the following after verifying its checksum.

```powershell
npm.cmd install --global --offline --ignore-scripts --no-fund --no-audit .\release\ziportal-0.1.22-cli-win32-x64.tgz
ziportal.cmd --version
```

## Check a packaged application

After building the project, the same desktop tests can launch the packaged executable. They set temporary homes for every instance. From the repository root on macOS run

```sh
export ZIPORTAL_EXECUTABLE="$PWD/release/mac-arm64/Ziportal.app/Contents/MacOS/Ziportal"
node scripts/check-desktop.mjs
node scripts/check-lifecycle.mjs
node scripts/check-pairing.mjs
unset ZIPORTAL_EXECUTABLE
```

For a local Windows unpacked build use

```powershell
$env:ZIPORTAL_EXECUTABLE = (Resolve-Path .\release\win-unpacked\Ziportal.exe).Path
try {
  node scripts/check-desktop.mjs
  if ($LASTEXITCODE -ne 0) { throw "Desktop checks failed" }
  node scripts/check-lifecycle.mjs
  if ($LASTEXITCODE -ne 0) { throw "Desktop lifecycle checks failed" }
  node scripts/check-pairing.mjs
  if ($LASTEXITCODE -ne 0) { throw "Pairing checks failed" }
} finally {
  Remove-Item Env:\ZIPORTAL_EXECUTABLE -ErrorAction SilentlyContinue
}
```

These checks require the development dependencies and compiled core. Use the installed executable path instead to test an installed build separately. The folder picker is substituted with temporary fixture paths. Check the real folder picker, installer, uninstaller, tray placement and OS prompts manually.
