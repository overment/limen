# From one watch to a home lab

I add a second machine when I can name what the first one can't give me: availability, a different platform or enough capacity for two independent tasks. The workflow on GitHub doesn't change.

## Start with different places

Example fragments for two **separate** machine configurations. Keep your working `engine` settings, sandbox and local paths. These names are invented.

```json
{
  "repositories": ["octo/hello-limen"],
  "machine": "cedar",
  "places": ["cedar", "pool"],
  "limits": { "mostRunsAtOneTime": 1 }
}
```

```json
{
  "repositories": ["octo/hello-limen"],
  "machine": "birch",
  "places": ["birch", "pool"],
  "limits": { "mostRunsAtOneTime": 1 }
}
```

**A place can also name a tool.** If only `birch` has a game engine, add `"engine"` to its `places` alone. An issue with `run:engine` then waits for `birch` and never starts on `cedar`. An issue has one `run:` label, so choose the tool instead of the machine. Limen doesn't check that the tool works: try it in that machine's job sandbox before you add the place.

Use a unique `machine` identity and a local runs folder on each host. Don't sync workspaces, locks or mutable build directories. Share App credentials only within one trust boundary. Both machines need their own Pi login, working sandbox, compatible build and the same repository policy. Check the [repository trust boundary](../limitations.md#reports-and-tasks) on **every** machine before enabling any watch.

Prepare the repository once. On the next host, review `limen repo add octo/hello-limen --no-prepare`, then apply with `--yes`. Verify the released setup files on the default branch and check each machine with `limen doctor --repo octo/hello-limen --engine --json`.

## Prove each step

1. Assign one disposable issue to `run:cedar`. Check the handoff, PR head and review. Repeat with `run:birch` on a different issue.
2. Put **one** label, `run:pool`, on a third issue. Either machine can claim it. Verify the [lock ref](../reference.md#daily-commands) during work and the run identity in the handoff afterwards. The second machine is not a second vote.
3. Before pooling real work, run the project's checks in a fresh private checkout in each host's job sandbox. The [offline readiness fixture](../reference.md#explain-a-jobs-prerequisites-offline) illustrates prerequisites; it doesn't test either host.
4. Increase slots slowly. A slot limits concurrent runs, not CPU, memory, disk, API quota or inference throughput. Watch dependency caches and the space consumed by simultaneous builds.

## Operate without guessing

Keep access to hosts and any monitoring private. Observe successful polls, the age of queued work and lock renewals from somewhere other than the worker itself. Optional traces explain attempts; a silent worker can't report why it went silent. Keep raw records away from shared dashboards.

## Update one watch at a time

Check the [update limitations](../limitations.md#versions-and-updates). Start with one canary and [one reviewed pin](../reference.md#update). Keep the previous revision and recovery instructions. There is no atomic fleet update.

- **Installed Mac releases compatible in both directions:** use the warm handover. The watch changes after its tick; detached runs keep their starting build.
- **Incompatible local handoffs or engine contracts:** add `--drain` to the pinned update so the old watch finishes its work first. In-place updates already drain, including the first move from an older updater to the Mac release layout.
- **Incompatible shared rules or records:** stop the rollout. A local drain cannot protect another machine. Verify every reader, including offline and rollback copies, before enabling new writes.

**Verify the migration** on each host before moving on. Match the selected checkout and the running watch's startup receipt to the pin, then check successful polls. Stop on a mismatch or missing evidence. A claim shows that the watch acquired the issue lock, not that an engine started or a result was published.

**Verify publication separately.** Follow work already in flight and a fresh attempt claimed by the new build. For a ready builder, check for one run mark with the right attempt and starting build, no publication failure, and one PR whose head and branch tip match the intended commit. If the watch is idle, leave publication unverified rather than dispatching work just to test the migration.
