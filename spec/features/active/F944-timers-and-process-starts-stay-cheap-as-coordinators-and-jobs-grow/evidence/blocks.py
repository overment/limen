#!/usr/bin/env python3
"""Lists the event-loop blocks in a V8 .cpuprofile and the hook functions that filled them.
A block is a run of samples with no idle sample between them. Usage: blocks.py PROFILE [MIN_MS]"""
import collections, json, sys

profile = json.load(open(sys.argv[1]))
least = float(sys.argv[2]) if len(sys.argv) > 2 else 20
nodes = {node["id"]: node for node in profile["nodes"]}
parent = {child: node["id"] for node in profile["nodes"] for child in node.get("children", [])}

def frames(node_id):
    names = []
    while node_id is not None:
        frame = nodes[node_id]["callFrame"]
        if frame["url"].endswith((".ts", ".mts")):
            names.append(f'{frame["functionName"] or "(anon)"}:{frame["url"].split("/")[-1]}')
        node_id = parent.get(node_id)
    return names

def idle(node_id):
    return nodes[node_id]["callFrame"]["functionName"] in ("(idle)", "(garbage collector)") and not frames(node_id)

at, block = 0.0, None
blocks = []
for sample, delta in zip(profile["samples"], profile["timeDeltas"]):
    at += delta / 1000
    if idle(sample):
        if block and block["ms"] >= least:
            blocks.append(block)
        block = None
        continue
    if block is None:
        block = {"start": at, "ms": 0.0, "where": collections.Counter()}
    block["ms"] += delta / 1000
    for name in set(frames(sample)):
        block["where"][name] += delta / 1000
if block and block["ms"] >= least:
    blocks.append(block)
for block in blocks:
    top = ", ".join(f"{name} {ms:.0f}" for name, ms in block["where"].most_common(6))
    print(f'{block["start"] / 1000:7.2f} s  {block["ms"]:6.0f} ms  {top}')
