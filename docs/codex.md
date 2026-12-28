# Optional Codex support

Scheduling, selection, preview and result retrieval all work without Codex. Install this integration only on devices where agents submit work. A worker has no reason to receive a chat ID, agent credentials or the startup hook.

## Install for one user

Install the [local CLI archive](packaging.md#command-line-archive) first. Review the [skill](../integrations/codex/ziportal/SKILL.md), [read-only hook](../integrations/codex/ziportal/scripts/session-start.mjs) and [installer](../scripts/install-codex.mjs). From the repository run

```sh
node scripts/install-codex.mjs --skill --hook
```

Omit `--hook` for the skill alone. The installer uses `CODEX_HOME` or `~/.codex`, preserves unrelated hook entries, and refuses to overwrite an existing Ziportal skill. It copies the files so changes in a Git checkout cannot silently change the installed script. Open **Settings → Hooks** or type `/hooks` in the Codex CLI to [review and trust the exact hook](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks). Reload skills or start a new session if the skill is not visible.

For startup or resume, the hook resolves the working directory against trusted local checkout bindings. An exact, unique project match with outstanding reviews can inject the validated project ID, review count and a fixed instruction to run `ziportal rules check`. Missing databases, unregistered directories, nested unrelated Git checkouts, ambiguous matches and projects with no reviews produce no output. The hook reads a local database and executes no project code. Verification still checks the policy when the hook is absent.

On Windows, run the installer with the Node executable you intend to keep. Its absolute path becomes part of the reviewed command. Check `ziportal.cmd --version` and `ziportal.cmd project list` from a new shell. A paired project can receive work without a local Git checkout. To associate a Windows development checkout with that project, use **Snapshots → Link checkout**, then review the active recipe under **Test rules**. Planning and script approval still belong on the coordinator. The managed snapshot folder is separate.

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
