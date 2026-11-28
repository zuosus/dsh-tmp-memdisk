# Temp disk guard

Takes over DeepSeek Harness (DSH) temp writes so they land on a supervised RAM
disk instead of accumulating in `/private/var`.

It does not try to block writes. It **redirects what it can and reaps the rest**,
because a plugin cannot intercept the filesystem.

---

## The problem we actually hit

On 2026-11-29 the macOS per-user temp directory
`/private/var/folders/r2/tyrkg2w94y7bpc47t_m_fy380000gn/` had grown to **56 GB**.
The data volume was at **92 %** (186 GB of 228 GB used, 17 GB free) and the
machine was close to unusable.

Breakdown of that 56 GB:

| Where | Size | Count |
|---|---|---|
| `T/dsh-site-submit-out-*` | ~19.5 GB | 1,563 |
| `T/dsh-site-submit-worker-*` | ~8.5 GB | 1,562 |
| `T/dsh-iconurl-out-*` | ~3.8 GB | 305 |
| other `T/dsh-*` temp dirs | ~23 GB | ~3,900 |
| **all `dsh-*` temp dirs** | **~55 GB (98 %)** | **7,374** |
| DSH's own `dsh-workspace-changes-*` | 5 MB | 7 |
| `C/` (clang and system caches) | 1.1 GB | — |

So the folder was essentially **entirely** leftovers from one project's test
suite, not from DSH itself.

### Root cause

`~/Code/dsh-site` renders a static site and bundles a Worker. Its tests execute
the real build and bundle:

```js
const out = mkdtempSync(join(tmpdir(), "dsh-site-submit-out-"));
```

**40 test files** call `mkdtempSync`; **zero** register a cleanup hook — no
`t.after`, no `after`, no `rmSync` anywhere in the suite. Every `node --test
test/` therefore leaks its build output permanently:

```
766 tests   14.8 s   1.1 GB   121 directories   ← one run
55 GB ÷ 1.1 GB ≈ 50 runs
```

macOS only purges a user's temp directory on reboot or after three days of
inactivity, so repeated test runs generate far faster than the OS reclaims.

### The memory-disk limit we measured

Moving that traffic to a RAM disk is not free of consequences. On a 2 GB APFS
RAM disk:

```
round 1   769 tests pass    733 MB    37 %    10.95 s
round 2   ENOSPC           1423 MB    72 %
full       5 tests fail    1999 MB    99 %    ENOSPC: no space left on device
```

**A RAM disk that fills up fails the build — it does not overflow to swap.**
`ram://` is a fixed-size block device; swap is managed per page by the kernel VM
subsystem and user space cannot designate a volume as its spill target. Memory
is also held for as long as the volume is mounted, so it cannot be partially
reclaimed — only emptied.

This is why supervision is mandatory rather than optional: something has to drain
the disk before it reaches 100 %.

---

## What this plugin does

Three mechanisms, because none of them alone covers the real writes.

### 1. Redirect

On activation it points the DSH process's `TMPDIR` / `TMP` / `TEMP` at the RAM
disk. Every child process that resolves `os.tmpdir()` inherits it, so builds and
tests run from DSH write to memory. Restored on unload.

### 2. Reap

Whatever still lands in the original temp directory — processes that ignore
`TMPDIR`, or compute their own paths — is swept on a timer. Directories matching
`dsh-*` older than `reapAgeMinutes` are moved into a spill directory on disk and
a JSON report is written.

### 3. Supervise

A launchd agent (`us.zuos.tmpguard`) watches the RAM disk's fill level, warns at
a threshold, drains to disk when idle, and records every event.

```
DSH process ──TMPDIR──▶ /Volumes/DSHTmp ──water level──▶ spill on disk
                              │                              │
                              └────────▶ JSON reports ◀──────┘
/private/var leftovers ──reap timer──▶ spill on disk
```

---

## Prerequisites

### macOS

macOS 10.13 or later (the minimum for APFS).

### No third-party tools required

Volume creation uses the built-in `hdiutil` + `diskutil`:

```bash
DISK_ID=$(hdiutil attach -nomount ram://<sectors> | head -1 | awk '{print $1}')
diskutil eraseDisk APFS DSHTmp "$DISK_ID"   # auto-mounts at /Volumes/DSHTmp
```

`ram://N` counts 512-byte sectors (2GB = 2000MB = 4096000 sectors).
`tmpguard.sh` wraps this flow, so TmpDisk no longer needs to be installed.

> History note: earlier releases depended on the
> [TmpDisk](https://github.com/imothee/tmpdisk) CLI
> (`brew install --cask tmpdisk`, 2.3.0+ for the standalone `tmpdisk` command).
> Its volume creation turned out to run exactly the two native commands above,
> so the dependency was dropped. A leftover `/usr/local/bin/tmpdisk` symlink
> from the old setup can be removed.

### Guard scripts

The plugin shells out to `tmpguard.sh` for volume creation, water-level checks
and draining. It expects the companion directory at
`$DSH_HOME/plugins/dsh-tempguard-plugin/daemon/`, installed as a launchd agent:

```bash
~/.dsh/plugins/dsh-tempguard-plugin/daemon/install-agent.sh install
```

If that script is missing the plugin degrades gracefully: it skips redirection
and only reaps.

### Disk space for spill

Draining still costs disk. Budget roughly one test run's worth of space per
drain, and prune `~/.dsh/plugins/dsh-tempguard-plugin/spill` periodically.

---

## Verified effect

| Measurement | Before | After |
|---|---|---|
| `TMPDIR` seen by DSH children | `/var/folders/.../T` | `/Volumes/DSHTmp` |
| System temp dir size | 3.9 GB | 641 MB |
| `dsh-*` leftovers in `/private/var` | 589 | 3 |
| Reaped in the first sweep | — | **586 directories** |

Full test suite on the RAM disk: **769 tests pass in 10.95 s**, versus 14.8 s on
the regular temp dir — about 26 % faster, because it avoids disk I/O.

Reports are written to `~/.dsh/plugins/dsh-tempguard-plugin/logs/`:

- `plugin-<time>-redirect-applied.json` — what the temp dir was, what it became
- `plugin-<time>-reaped.json` — how many directories moved, from where to where
- `plugin-<time>-mount-missing.json` — volume absent, redirection skipped
- `plugin-<time>-plugin-unloaded.json` — environment restored
- `plugin-<time>-cleanup-spill-ai.json` — manual AI cleanup of spilled files
- `plugin-<time>-cleanup-spill-ai-failed.json` — manual cleanup could not get a usable reply
- `report-<time>.json` — water level, drain, recovery from the daemon

A reap report:

```json
{
  "at": "2026-11-28T18:19:45.234Z",
  "event": "reaped",
  "from": "/var/folders/r2/tyrkg2w94y7bpc47t_m_fy380000gn/T/",
  "to": "/Users/chi/.dsh/plugins/dsh-tempguard-plugin/spill/2026-11-28T18-19-45-129Z-plugin",
  "moved": 586,
  "candidates": 586
}
```

---

## Configuration

Edit `config` on the plugin row in `cordis.patch.yml`:

| Key | Default | Meaning |
|---|---|---|
| `mount` | `/Volumes/DSHTmp` | RAM disk mount point |
| `redirectProcessTmp` | `true` | Redirect the process temp directory |
| `reapAgeMinutes` | `10` | Age before a leftover counts as stale |
| `intervalSeconds` | `60` | Sweep interval |
| `reapPrefix` | `dsh-` | Directory name prefix to sweep |
| `guardScript` | `$DSH_HOME/plugins/dsh-tempguard-plugin/daemon/tmpguard.sh` | Daemon entry point |
| `spillRoot` | `~/.dsh/plugins/dsh-tempguard-plugin/spill` | Where reaped data goes |
| `reportDir` | `~/.dsh/plugins/dsh-tempguard-plugin/logs` | Where reports go |
| `aiCleanup` | `false` | Let a model decide what to delete at the water line (off = spill) |
| `aiCleanupThresholdPct` | `90` | RAM-disk used percentage that triggers cleanup (50–99) |
| `aiCleanupModel` | `''` | `provider/model`; empty follows the model you are using |
| `notifyOnCleanup` | `true` | Send a system notification after each cleanup |

---

## AI cleanup settings

The four switches at the bottom of that table are live. Change them in the app
under **Plugins → the `dsh-tmpguard` row → Configure**; the next water-level
check uses the new values, with no plugin reload and no interrupted build.

| Setting | Default | Meaning |
|---|---|---|
| AI cleanup | off | At the threshold, hand the RAM disk inventory to a model for cleanup |
| Threshold | 90 % | RAM-disk usage that triggers cleanup; 50–99 |
| Model | follow current | Optional `provider/model`; empty follows your current model |
| Notify on cleanup | on | One system notification after each cleanup |

**With AI cleanup off — the default — crossing the threshold spills the whole
volume to disk and no model is called.** That is the safe baseline: nothing
is deleted, everything moves to the spill directory where you can inspect it.

Turning it on changes the decision only: the plugin sends the usage figure and
the list of top-level entries (largest first, capped at 40) to the chosen
model, which must answer with a JSON object listing names to delete. The plugin
deletes only names it actually sent, never the system metadata directories or
its own state directory, and at most 200 entries per round. A reply that cannot
be parsed as JSON, or that names something not on the list, means nothing is
deleted that round — and when no model is available or the call fails, the round
falls back to a spill rather than leaving the RAM disk full. A notification
follows every cleanup — AI or spill — and a failed notification never fails the
cleanup itself.

---

## Manual cleanup of spilled files

Spilled files live on disk, so they still count toward disk usage. The runtime
status section has a **Clean up spilled files with AI** button: it lists the
temp folders already under the spill directory (`spillRoot`), sends the
inventory to the configured cleanup model (empty `aiCleanupModel` follows the
current selection), and deletes only the relative names the model picks from
that list. Names outside the list, protected metadata entries, paths with `..`
and empty buckets are refused or pruned; deleting an entry is permanent, since
the spill copy is the only copy left.

The button is disabled while the status snapshot is unknown or no model is
available. Each run appends `plugin-<time>-cleanup-spill-ai.json` (or
`-failed`) and, when `notifyOnCleanup` is on, sends one notification. This is
manual: it does not depend on `aiCleanup` being enabled, and it does not touch
the water-line policy.

---

## Managed RAM disks

The configuration page lists every `ram://` RAM disk this plugin created or
supervises, with its mount point, size, usage and origin. It recognises a disk by
the configured `mount`, the daemon's `VOL_NAME`, or an entry in the plugin's own
registry (`$DSH_HOME/plugins/dsh-tempguard-plugin/memdisks.json`), so disks this
plugin attached are still recognised after a restart.

**Every disk this plugin creates is named with the `DSHTmp` prefix** — that is the
discovery mechanism, not a naming habit. After a DSH restart the registry may be
gone and the configured mount point may be stale, but any mounted `ram://` volume
whose name starts with `DSHTmp` is one this plugin made, so activation reconnects
to it instead of creating a second disk and doubling the memory held. Names
without the prefix are rejected at creation rather than silently rewritten.

The daemon's `tmpguard.conf` is held to the same rule: if `VOL_NAME` lacks the
prefix it is rewritten to `DSHTmp` (with `MNT` moved along when it was the
auto-mount point `/Volumes/<old name>`), and the rewrite is **skipped while the
old volume is still mounted** — renaming then would make the daemon create a
second disk while the first still holds its memory.

When none exists, the page offers a size field (default from the daemon's
`VOL_SIZE`, bounded by half the physical memory and 16 GB) and a **Create RAM
disk** button. Creation runs the same two native commands as the daemon —
`hdiutil attach -nomount ram://N` then `diskutil eraseDisk APFS` — and records the
new device in the registry. A failed `eraseDisk` detaches the half-built volume so
no orphan keeps occupying memory. On non-macOS this section degrades to a short
notice.

---

## What it cannot do

1. **It cannot intercept filesystem writes.** Neither the kernel nor Cordis
   offers user-space hooks into arbitrary writes. Anything that ignores
   `TMPDIR` and writes outside the swept prefix is not caught at write time —
   only reaped afterwards if it matches `dsh-*`.
2. **It only covers the DSH process tree.** Other applications writing into
   `/private/var` are out of scope.
3. **A full RAM disk still fails the build.** Supervision makes that unlikely,
   not impossible; the drain window can be missed by a large burst.
4. **Draining is not free.** Moving 1.4 GB from memory to disk takes about four
   seconds; during a drain the volume is briefly held.
5. **Un-drained RAM disk contents are lost** on unplug or restart, by design.
6. **This treats a symptom.** The leak itself is the missing cleanup hook in
   `dsh-site`'s 40 test files. Fixing that stops 1.1 GB per run from being
   generated at all.

---

## Layout

```
~/Code/dsh-tmpguard-plugin/         this plugin (installed bundle, source)
  index.js                          redirect + reap
  cordis.patch.yml                  loader entry and defaults
  locale/{en,zh}.json               display metadata
  docs/DETAIL.md                    plugin detail page
  icon.svg                          memory module artwork

$DSH_HOME/plugins/dsh-tempguard-plugin/   plugin-owned data, alongside other
  daemon/                                 DSH plugins (analytics.json, config.yml…)
    tmpguard.sh                     create / check / drain / status
    tmpguard.conf                   thresholds and paths
    run-on-tmpdisk.sh               run one command on the RAM disk
    install-agent.sh                launchd agent installer
    README.md                       daemon notes
  logs/                             plugin-*.json and report-*.json
  spill/                            drained RAM disk contents
```
