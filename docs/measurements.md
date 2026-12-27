# Synthetic storage measurements

Five one-byte edits added **5,120 bytes of new source objects on each endpoint**. A full copy of the 27-file project after each edit would account for 7,872,000 source bytes. The edits changed the same 1,024-byte file each time. Each distinct version generated one new whole-file object. Database activity, retained copies and scratch work add separate costs.

## Reproduce

Run either command from a development checkout with dependencies installed. The second command emits JSON.

```sh
npm run measure:storage
npm run --silent measure:storage -- --json
```

[The benchmark](../scripts/measure-storage.mjs) creates two disposable Portal homes, a synthetic checkout and a managed destination under the operating system's temporary directory. A real coordinator and paired worker communicate over loopback. The worker uses fixed capacity and power samples. There are no project dependencies, scripts, jobs, external services or personal files. The script removes the fixture at exit.

## Example run

The measurements below came from an Apple silicon Mac running Node 26.15.1 and SQLite 3.54.1. All sizes are bytes. The fixture consists of 24 distinct 65,536-byte filler files, 256 bytes each of HTML and CSS and a 1,024-byte JavaScript module. The total is **1,574,400 bytes**. The coordinator publishes explicitly unverified checkpoints to the trusted worker. Hash checks cover the deployed files and retained versions.

| Phase | Changed files | Changed source bytes | New objects per endpoint | New object bytes per endpoint | Growth in worker's active and retained copies |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial capture and sync | 27 | 1,574,400 | 27 | 1,574,400 | 1,574,400 |
| Unchanged capture and sync | 0 | 0 | 0 | 0 | 0 |
| First two edits combined | 2 | 2,048 | 2 | 2,048 | 3,148,800 |
| Next three edits combined | 3 | 3,072 | 3 | 3,072 | 0 |
| Offline rollback | 1 | 1,024 | 0 | 0 | 0 |

Each object store ended with 32 files totaling 1,579,520 bytes. The worker held one active copy and two retained copies totaling 4,723,200 bytes, plus a 36-byte ownership marker. The [managed store](storage.md) rotates these copies for rollback and reuse. The benchmark shut down the coordinator listener before rolling back, verified the earlier version and checked that the source kept its unpublished edit.

- A disposable workspace added 1,574,400 bytes. Overwriting its module and writing a 256-byte profile probe left the active copy, original checkout and stored object intact. Cleanup reclaimed all 1,574,656 logical bytes.
- The [preview host](preview-host.md) mirrored 1,536 bytes and retained a five-byte port preference. The worker fetched the authenticated renderer and connected to the Vite WebSocket. An unpublished edit produced a hot update and changed the served module. Mirror size stayed constant and both object stores stayed unchanged. Closing the host removed the mirror.
- The quiet comparison used 32 read-only status rounds. Separate runs performed 32 empty worker polls, 32 unchanged catalog refreshes and 32 further empty polls with the authenticated preview open. Each warm group showed zero database row changes and zero observed file-length growth. The first poll and catalog check are counted separately below.

## SQLite activity

The table shows growth in write-ahead log (WAL) lengths and changes in each connection's `total_changes()` counter. The baseline starts after registration, pairing, linking and worker construction.

| Phase | Coordinator WAL | Worker WAL | Coordinator row changes | Worker row changes |
| --- | ---: | ---: | ---: | ---: |
| First empty poll | 0 | 12,360 | 0 | 0 |
| First catalog check | 0 | 8,240 | 0 | 1 |
| Initial capture and sync | 16,480 | 37,080 | 2 | 7 |
| Unchanged capture and sync | 0 | 8,240 | 0 | 2 |
| Five edits combined | 127,720 | 189,520 | 10 | 30 |
| Scratch and preview phases | 0 | 0 | 0 | 0 |
| Offline rollback | 0 | 16,480 | 0 | 4 |
| **Total growth** | **144,200** | **271,920** | **12** | **44** |

The first worker poll initializes settings storage. An unchanged sync still reserves and releases the destination lock. WAL lengths went from 778,712 to 922,912 on the coordinator and from 737,512 to 1,009,432 on the worker. Each main database stayed at 4,096 bytes and its shared-memory sidecar stayed at 32,768 bytes while open. After close the main databases measured 389,120 and 401,408 bytes respectively. Both WAL and shared-memory sidecars were gone.

## Interpretation

Changed source bytes count the full lengths of differing files relative to the active manifest. Object counts and directory sizes are measured at phase boundaries. A same-size rewrite can show zero growth. Temporary staging, copy-on-write sharing, metadata, WAL reuse, checkpoint timing, filesystem caching and device behavior can all change physical writes. The full-copy figure is a calculated comparison. Schema revisions and SQLite versions may change the observed lengths.

These short, consecutive rounds omit Electron browser storage, dependency installation, actual test suites, packaging and long-running desktop activity. The experiment measures neither network traffic nor drive endurance. Repeat the workload on each target system with representative projects and operating-system write counters before estimating a device budget.
