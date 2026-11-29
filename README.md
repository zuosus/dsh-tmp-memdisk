![Temp disk guard hero](hero.png)

# Temp disk guard

## 1. What problem it solves

I ran the tests again and again, and every run left a pile of temporary files
behind. I never cleaned them up, and never had to — until one day I noticed the
disk was almost full: over 50 GB of junk, the volume at 92 %, only about 17 GB
left. The machine had become painfully slow and close to unusable. That mess was
almost entirely my own test runs, and macOS only clears that folder on a reboot
or after three days of inactivity — so it kept growing far faster than the
system could reclaim it.

This plugin keeps it from happening again: whatever can go into memory does,
whatever escapes is swept away regularly, and before memory fills up its
contents are moved out to disk. The disk keeps its breathing room and the
machine stays responsive.

## 2. The idea behind the solution

Three layers, each covering what the previous one misses:

1. **Redirect** — send temporary output to a dedicated RAM disk. Most build and
   test files land in memory and disappear when the process exits.
2. **Reap** — some programs ignore this and still write to the system temp
   directory. A timer sweeps the stale leftovers from there into a holding area.
3. **Supervise** — a RAM disk has a fixed size, and filling it fails the build. A
   background watcher tracks usage, warns when it runs high, and drains the
   contents to disk when idle to free space again.

```
writes ──▶ RAM disk ──▶ drained to disk when nearly full
   └─────▶ system temp dir ──▶ swept on a timer
```

Redirect handles the vast majority of writes, reap catches the stragglers, and
supervision keeps the RAM disk from ever filling up.
