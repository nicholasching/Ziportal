# Atlas field notes

Atlas is a local notebook for trying Ziportal with disposable data. It includes a browser renderer, a small Electron shell and four Node tests. Its development server and test suite work offline from a plain copy of [atlas](atlas) with Node 24 and npm. They need no dependency installation.

## Try the notebook

From the Ziportal repository root, run these commands.

```sh
npm --prefix examples/atlas test
npm --prefix examples/atlas run dev
```

Open the printed loopback address. Create a note with **+**, enter a title and press Enter to start writing. Pin the note, reload, then try searching for a word in the body. A narrow window has a **Notes** button to return to the list.

The server picks a free port each time. Atlas saves edits to `localStorage` for the current profile and address. A different port, device or profile can show a fresh notebook. Use sample text. Snapshots contain source files and the starter notes, and exclude your local edits to the notebook.

Stop the server with Ctrl+C or type `q` and press Enter in its terminal. The server and standalone shell use an exclusive `.ziportal-running` marker to prevent replacing an active snapshot. If a crash leaves a marker behind, confirm that the launch has ended before removing it.

Two other ways to try Atlas are available in a development checkout.

- Run `npm --prefix examples/atlas run desktop` with the repository's Electron dependency installed. The optional standalone shell keeps a separate Atlas Example profile.
- Enroll a copy as a trusted project and open a [Ziportal preview](../docs/preview-host.md). The private Vite host serves `renderer/` directly. Edit the copy's `renderer/styles.css` or `renderer/app.js` to try a live update. Open a sandbox preview to check profile separation.

## Run an approved check

The [sample policy](atlas-policy.json) defines a single check, `atlas.notes`. It pins the `test` script to `node --test`. The worker never needs to launch the dev server or Electron. Review the sample sources and the [execution model](../docs/runner.md) before trusting the project. A script digest protects the command text. The tests and their imports still execute code from the selected snapshot.

For an isolated run, use a fresh terminal in the repository root after installing Ziportal's development dependencies. The following POSIX shell commands create a temporary copy and keep Ziportal's state separate from your usual projects.

```sh
npm run build:core
ATLAS_ROOT="$(mktemp -d)"
export ZIPORTAL_HOME="$ATLAS_ROOT/state"
cp -R examples/atlas "$ATLAS_ROOT/atlas"
node dist/src/cli.js project add "$ATLAS_ROOT/atlas" --name atlas
node dist/src/cli.js -p atlas rules inventory
node dist/src/cli.js -p atlas rules propose examples/atlas-policy.json
```

Check that the inventory's `test` digest matches the policy and that all examples match. Replace `PROPOSAL_ID` with the returned `id`. After approval, substitute the returned `version` for `REVISION`. The plan command prints the `plan.id` to use for `PLAN_ID`.

```sh
node dist/src/cli.js -p atlas rules approve PROPOSAL_ID
node dist/src/cli.js project trust atlas --revision REVISION
node dist/src/cli.js -p atlas plan --run
node dist/src/cli.js -p atlas worker --once
node dist/src/cli.js -p atlas gate PLAN_ID
```

An available local worker should return `accepted` and the gate should report `"verified": true`. To try script drift, change the temporary copy's `test` script to `node --version` and run `plan --run` again. Look for `changed-script` and an empty job list. Close the temporary terminal when finished and discard the temporary folder.

## Repeat the automated checks

Run `npm run test:atlas` from the repository root for the hidden Electron interaction test. It checks note editing, persistence, live updates, compact layouts and an isolated sandbox. It also keeps a synced copy running during a second publication, verifies the sync guard and activates the update after shutdown.

After `npm run build:core`, run `node --test dist/test/atlas.test.js` for the worker, script drift and offline `npm run dev` tests. Both checks use disposable folders.

## Desktop first run

Choose **Create Atlas example** in an empty Ziportal manager to create the notebook without a terminal. Select the parent folder for a new Atlas directory outside Git. Existing copies stay untouched. This enrolls a fixture-only project. In **Test rules** choose `test`, select the option to run it before activating a synced copy, review the proposed changes and approve and trust the revision. This creates a basic catch-all check. The JSON policy above adds named paths, required inputs and more selection examples.

The JSON policy also specifies `atlas.notes` as a staged smoke check. A failing check prevents activation. To publish source from the CLI after verification, run `ziportal -p atlas publish first --plan PLAN_ID`, link a new destination with `ziportal project link atlas --store DESTINATION` and run `ziportal sync atlas`.
