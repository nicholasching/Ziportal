# Source snapshots and offline copies

The coordinator captures a checkpoint independently of a live preview. A trusted companion can download one publication into its **Local snapshot folder** and start the project from there while disconnected. The folder is a replaceable copy. Keep working files in a separate checkout and application data in a separate profile.

## Compare checkouts and snapshots

Use **Snapshots → Source and snapshots** to compare devices. The verified ID comes from the latest verified publication. **Current** means the installed ID matches that publication. A source checkout can have uncommitted changes after publication. Its current branch and the published snapshot have separate identities.

When two or more connected devices report linked commits, one graph appears below all the device rows. With two devices, each line gives that checkout's position relative to the other. For example, **2 ahead · 1 behind** means this checkout has two commits the other lacks and is missing one commit from the other. With three or more checkouts, each peer is compared with the first linked device, marked **Reference**.

For two different commits, the dot at the split marks the shared commit. When only one device has new commits, a short straight line points to the earlier checkout and the other line curves toward the newer one. When both have unique commits, both lines carry commit dots. The graph shows up to six dots per line. Read the labels for exact counts. **Shared history unavailable** means neither device could establish the relationship from its available history. **Matching short ID** means an older desktop reported only a short commit ID, so Ziportal cannot confirm a match.

![The Mac checkout is 20 commits ahead on the same history](images/checkout-linear.png)

![Two checkouts with independent commits after a shared ancestor](images/checkout-diverged.png)

**Same commit** can appear alongside different edits. Ziportal reports staged, modified, untracked and conflicted paths as counts. A partially staged file can contribute to two counts. The check mark or text such as **20 commits ahead of origin/main** compares that branch with its last locally known tracking ref. Both checkouts can be in sync with their upstreams and still differ from each other.

![Two devices at the same commit with one locally modified file](images/same-checkout.png)

Run a fetch in your usual Git client when you want newer tracking information. Ziportal never fetches, pushes or authenticates with GitHub for this view. A shared remote appears once. A recognized GitHub remote on the local device opens its repository page only on click. Unsupported configurations, including executable repository filters, can make status unavailable.

The managed copy excludes Git metadata. To inspect a separate clone on a source-enabled companion, use **Link checkout** and select an existing Git folder outside the managed copy. Changing the checkout for a scripted project resets local script trust. Review the current recipe again before resuming checks.

With source access and trust, the desktops exchange these counts, branch and upstream labels, a recognized remote identity, snapshot IDs and active preview information in the background for each shared project, even when you select another one. File names, local paths, raw remote URLs and Git credentials stay out of status reports. The coordinator and each paired device exchange their own summaries directly. A fixture-only pairing shares system identity and fixture results without workspace status.

For the comparison, source-enabled trusted peers also exchange opaque fingerprints for the current commit and up to 16 linear predecessors. When those fingerprints do not overlap, either checkout with both commits can verify their identities and use Git to count the commits unique to each side, including across merges. That device returns the counts for the two tips to its paired peer. Ambiguous identifiers, shallow history or missing commits can prevent that comparison. Commit messages, authors and file contents stay out of the graph.

## Source allowlist

Update both desktops and CLIs to 0.1.10 or newer before proposing exceptions. The default filter can exclude a legitimate module named `secrets.ts`. Review each exception in the project that needs it.

1. Open **Test rules** on the coordinator. Choose **Manage files** for the active recipe or **Full plan → Edit allowlist** on a pending proposal to preserve its proposed checks.
2. Select **Review file**. Inspect the entire file for credentials and personal data. The dialog reads the current file locally. Only include code you intend to share with every source-enabled device on this project.
3. Choose **Include file**, then **Create proposal**. This leaves the original proposal intact. Identify the new proposal by its short ID and the **Added** entry. Check its command bodies, file paths, fingerprints, platforms and examples before choosing **Approve revision**.
4. Review and trust the exact revision separately on each participating device. Refresh the companion's projects if needed. Run a [fresh verification](codex.md#verify-a-checkpoint). Include the module in the relevant suites' `requires` lists when missing it would invalidate the check.

![Reviewing a synthetic source file and its fingerprint on the coordinator](images/source-review.png)

The allowlist accepts up to 64 individual relative paths per project. Only regular UTF-8 code files up to 512 KiB whose names triggered the `secret` or `secrets` filename rule are eligible. In Git, discovery is limited to tracked files. There are no folder or wildcard grants. Vaults, credentials files, environment files, private keys, dependency folders, links and other hard exclusions stay excluded. Ziportal rejects some recognizable credential patterns, but embedded secrets can evade detection. Review the contents yourself.

Approval pins the exact SHA-256 digest of the bytes, including line endings. Changes or deletions block normal capture. Use **Manage files → Review update → Update fingerprint** or **Remove** and propose the change. An ineligible file must be removed from the list. Approval of the new revision invalidates prior trust. The receiving device validates the project, path and digest against its own trusted revision before fetching protected bytes.

Revoking permission blocks subsequent access to that exception, including rollback to a superseded fingerprint. Existing copies remain on disk. A new sync can still check the integrity of an old installed tree before replacing it. The allowlist applies to source snapshots. Live preview retains its own exclusions.

## Publish and use a checkpoint

Run the CLI examples with `node dist/src/cli.js` in place of `ziportal` when working from the source tree. The example assumes a registered project named `sample`, an approved verification plan and a destination that has reviewed the current project revision. Remote devices need a source-sharing invitation.

```sh
# Coordinator
ziportal -p sample publish reviewed --plan "$PLAN_ID"

# Companion
ziportal project link sample --store "$HOME/Ziportal-Sample"
ziportal sync sample
ziportal -p sample snapshot
cd "$HOME/Ziportal-Sample"
npm run dev
```

The existing project must supply its own `dev` script. Dependencies, project-specific services and network features still have their own prerequisites. Sync prepares trusted npm dependencies and parses the package manifest in staging. A configured, reviewed smoke suite also runs in staging with a disposable profile. The storage API accepts a `SyncOptions.validate` callback for project-specific migration checks. A generic copy cannot determine whether personal application data is compatible with an older release. See [trusted npm checks](runner.md).

On Windows use a new or empty local folder, for example `ziportal project link sample --store "$HOME\Ziportal-Sample"` in PowerShell. Keep both the folder and its hidden sibling staging directory on the same local disk. Avoid shared or synchronized directories. Only one authority can own the destination.

- `publish --plan` checks the current gate before publishing a verified revision. Use `ziportal -p sample publish candidate --preview` for an explicitly unverified checkpoint. Ordinary sync selects the latest verified publication. `ziportal sync sample --preview` permits the latest publication even when unverified.
- `ziportal -p sample snapshot` shows the active revision, activation time, previous revision and whether recovery is pending.
- `ziportal rollback sample` restores the previous source and compatible dependencies without contacting the coordinator. It leaves application data and the Git checkout alone.

## Capture boundary

For Git checkouts, capture reads tracked working-tree contents including edits and deletions. The dispatch flag `--include-untracked` also selects nonignored new files. In the API, `CaptureOptions.include` selects only listed relative files or directories, including untracked files. `exclude` skips additional paths. Outside Git, capture walks the selected source tree. Nested Git metadata, dependencies, generated output, common credentials, local databases, user data and caches are excluded. Review the source before granting access. Filename rules cannot identify secrets embedded in ordinary source or arbitrary personal file names.

Two complete scans must agree on all paths, content hashes and executable markers. Three failed attempts stop capture. A project-scoped SHA-256 ID covers this canonical manifest. Capturing identical contents returns the original creation timestamp. Portable names reject path traversal, Windows device names, alternate streams, case collisions and incompatible file/directory pairs. Source links and special files are unsupported. Limits are 50,000 files, 64 MiB per file and 512 MiB of source per snapshot. Transport response limits can also bound the manifest size.

Private content-addressed storage retains each distinct object once. The transport checks the requesting device and project. `readBlob` additionally requires membership in that exact project manifest. Partial downloads resume at object boundaries, and import requires a valid manifest and every matching object. Automatic garbage collection of historical manifests and blobs is not implemented. Monitor the private data directory. Keep objects referenced by outstanding jobs, baselines and retained copies.

Each check gets a separate disposable source tree and profile. Its writes cannot mutate the immutable object files or another check's workspace through shared links. The runner supplies the execution environment. This is process-level separation for trusted projects, without OS-level confinement.

## Activation and recovery

1. Resolve real directory paths. Refuse Git checkouts, overlapping source or application folders, unrecognized staging directories and nonempty unmanaged destinations.
2. Reserve the destination using a SQLite owner token. A live owner blocks concurrent updates across connections. A dead owner can be reclaimed. If the PID has been reused, wait for the owner to exit before retrying.
3. Verify the current directory identity and source. A substitute directory with identical files, local source edits, unexpected files or links stop activation. Generated build directories, dependencies and caches are disposable. Keep user files out of these locations.
4. Build the next version in a private sibling slot. Initial copies may use copy-on-write where supported. Active, rollback and warm staging slots rotate to limit repeated writes. Warm slots retain identical source files. Compatibility checks include package manifests, lockfiles, local tar archives, runtime, ABI, platform, architecture and the adapter's toolchain identifier.
5. Check the candidate in isolation. Verify its source and installed dependencies again, recheck the destination and running state, then journal the swap. The companion checks for its own active previews. A cooperating application can create `.ziportal-running` at the destination before opening it and remove the marker after exiting. The store honors this marker during sync, rollback and recovery. Close other ordinary project processes before updating because arbitrary external writers cannot be detected reliably.
6. Rename the existing directory into retained storage and rename the prepared one into place. A rename failure restores the old directory when possible. A process exit between these operations leaves a durable journal. The next update or `SnapshotStore.recover` restores the previous directory or verifies the completed swap against its expected directory, manifest and dependency records. Ownership or content mismatches leave the journal pending and files in place. Preserve the sibling directory and private database while investigating.

### Installed dependencies

The store fingerprints installed package paths, modes, contents and relative link targets. It permits relative links resolving inside the staged copy. Absolute links, external links, hard-linked files and special files stop preparation. Some workspace managers use absolute Windows junctions and need a project-specific installation strategy. Top-level `.vite`, `.vite-temp` and `.cache` directories inside each dependency tree are disposable and excluded from the fingerprint and ordinary reuse.

Changed or missing package contents cannot be silently reused. A trusted preparation can repair a damaged tree while keeping the previous usable revision available. Rollback checks the earlier tree and its toolchain offline and refuses damaged dependencies. It never reruns an installer or a smoke script. Fingerprinting adds read work for large dependency trees. The [synthetic storage benchmark](measurements.md) uses a dependency-free project.

Directory swaps briefly leave the destination name absent. This recovery design covers process interruption on the same filesystem. It does not promise recovery after disk failure or loss of private state. Keep separate backups of important data. The `writtenBytes` statistic counts changed source bytes only. It excludes dependency installation, staging copies, caches and filesystem overhead and cannot measure physical SSD wear.

## Verification

```sh
npm run build:core
node --test dist/test/storage.test.js dist/test/storage-transfer.test.js
```

Synthetic tests cover immutable capture, an isolated temporary Git index, scoped incremental transfer, corrupt objects, scratch isolation, file-to-directory transitions, bounded staging, lock contention, a simulated locked rename, running and edited destinations, ownership loss, dependency damage and rollback. Four real child processes exit on opposite sides of the directory swap during sync and rollback. A paired loopback transfer resumes after a simulated interruption, installs a local npm archive, downloads a single changed object, refuses an archive with a stale integrity pin and starts a disposable project with its usual `npm run dev` in offline npm mode before and after rollback. These checks run on the current operating system. Native Windows file locking and physical device sleep need separate testing.

To inspect a linked copy use `ziportal -p sample snapshot`. If `recoveryPending` is true, close any active app using that directory and choose **Recover locally** under **Snapshots**, or run `ziportal -p sample recover`. Recovery requires neither a coordinator connection nor approval of new code. A recovery reconciles an interrupted swap. A separate `ziportal -p sample rollback` deliberately selects an earlier retained version.
