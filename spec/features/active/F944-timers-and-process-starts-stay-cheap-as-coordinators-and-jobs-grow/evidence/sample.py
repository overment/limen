#!/usr/bin/env python3
"""Count new processes per (parent, command) by sampling ps. Usage: sample.py SECONDS [INTERVAL]."""
import collections, os, subprocess, sys, time

seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 30
interval = float(sys.argv[2]) if len(sys.argv) > 2 else 0.05


def snapshot():
    out = subprocess.run(["ps", "-Ao", "pid=,ppid=,args="], capture_output=True, text=True).stdout
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3:
            rows[int(parts[0])] = (int(parts[1]), parts[2])
    return rows


first = snapshot()
names = {pid: args for pid, (_, args) in first.items()}
seen = {}
me = os.getpid()
start = time.time()
samples = 0
while time.time() - start < seconds:
    rows = snapshot()
    samples += 1
    for pid, (ppid, args) in rows.items():
        names.setdefault(pid, args)
        if pid not in first and pid not in seen and ppid != me:
            seen[pid] = (ppid, args)
    time.sleep(interval)
elapsed = time.time() - start


def short(args):
    words = args.split()
    head = os.path.basename(words[0]) if words else "?"
    tail = " ".join(os.path.basename(w) if "/" in w else w for w in words[1:4])
    return f"{head} {tail}"[:90]


counts = collections.Counter()
for pid, (ppid, args) in seen.items():
    counts[(ppid, short(args))] += 1
print(f"{elapsed:.1f}s, {samples} samples, {len(seen)} new processes ({len(seen) / elapsed:.2f}/s)")
for (ppid, cmd), n in counts.most_common(40):
    parent = short(names.get(ppid, "?"))[:50]
    print(f"{n:5d} {n / elapsed:6.2f}/s  parent {ppid} [{parent}]  {cmd}")
