# Already using Limen?

**Do not install over a working system.** Check the revision, launcher path and service first. The same command name does not prove that the versions match.

## Limen 0.1

**Keep your current installation intact.** This is a different execution model, not an update to a running 0.1 workspace. There is no automatic conversion in this alpha.

| 0.1 | This 1.0 alpha |
| --- | --- |
| `limen` and the old command set | `limen` from this checkout's `install` |
| Local workers, old hooks and coordinator state | A watch, GitHub issues and a branch per issue |
| Local landing procedure | PR review and the repository's merge rule |

I haven't carried over every 0.1 feature. Don't assume that existing seat rules, wake integrations, visualizations, tracker mirrors or local pre-push checks have an equivalent in this release. A GitHub merge won't run a local hook on your laptop.

## Trying the new workflow

1. Record your working 0.1 revision, launcher path and how you normally stop and restart it. Keep the checkout, hooks, local branches, configuration and outstanding tasks together. Don't pull the new tree over that copy.
2. Use a different OS user or spare host and a new private repository. Follow the [first task](docs/getting-started.md). Don't reuse old extensions, move credentials or create a shell alias between the commands.
3. Compare the resulting PR with the evidence your old process required. Before moving a real project, decide where every required check will run. Keep manual merge until you've verified those checks on the exact head.
4. Move one project at a time. Stop assigning new work to the old process and confirm its outstanding work is safely landed or preserved. Recreate only the tasks you still want as separate issues. Never let both systems own the same landing.

If a trial fails, stop new assignments, check for active work and reconcile the branch, PR and any unpublished commits before returning to the earlier system. Don't erase run folders to reset state.

## Earlier 1.0 installations

**Stop before an update preview or rollback.** Some earlier 1.0 installations use a different launcher and entry point. This version uses `~/.local/bin/limen` and `bin/limen.ts`. The old updater fetches first. It can move local `origin/main` and then fail to load the staged entry. That can invalidate rollback evidence even when the working tree and service do not move. If this happened, record the refs, actual HEAD, running build and selection. Check for unfinished work. Do not retry, reset a ref, add a shim or point `current` at another tree.

Before using either updater, check the installed tree and an independent local checkout of the reviewed target. Pass their absolute paths as `installed` and `target`. On a Mac include `app` as the installed tree. Append the physical target of `current` and every retained release to the call when present. Stop if you cannot account for all copies. This check reads files only. It does not fetch or execute either version.

```sh
check_entries() {
  for tree do
    if [ -z "$tree" ] || [ ! -f "$tree/bin/limen.ts" ] || [ -L "$tree/bin/limen.ts" ]; then
      printf 'Refuse update or rollback: check %s/bin/limen.ts\n' "$tree" >&2
      return 1
    fi
  done
}
check_entries "$installed" "$target"
```

A refusal rules out the [ordinary updater](docs/reference.md#update) in **both directions**. A pass checks only the entry. It does not verify the source, service or record formats.

### Stopped replacement and recovery

Use this sequence only for a disposable rehearsal. A live switch needs separate owner approval. Do not use it to convert 0.1.

1. Pin both commits and the source. Check `type -a limen`, the launcher path in the existing service, `~/.local/bin/limen`, Node, service arguments, HOME, PATH, XDG overrides and the runs folder. Verify ownership without executing unknown files. Record the active build. On a Mac also record the anchor HEAD, absolute selection and release inventory. Prepare and verify a clean independent target and service template before interruption. Stop on a collision, unresolved switch guard or unknown state.
2. Suspend provisioning, watchdogs, automatic restarts and other writers. Stop admission. Drain with the compatible reader. [Reconcile all work](docs/reference.md#update), including detached processes, unlisted repositories, pending pushes and publication. A quiet watch or an `over` file is not proof. Verify reader compatibility in both directions. Stop the service and verify again that no work or lock remains. A restart can admit new work immediately.
3. With exclusive access, save the service file, verified previous launcher and installed tree at unused sibling names outside their active paths. On a Mac save `current` **as a link**, the entire `releases` folder and `.release-pair` if present. Record absent parts too. Do not move config, credentials, repositories or runs. This is not atomic. After any interruption, inspect all paths before resuming.
4. Put the clean target at the original tree path with no prior selection. Use its `./install` with an empty launcher destination. Check shell resolution, launcher bytes and `limen version` against the pinned tree. Render the new service. Check the absolute launcher, working folder and fleet selectors together. Test failure and recovery before any claims.
5. **Rollback:** inhibit restart and verify stopped and idle again. If new work may exist, reconcile its effects first. Preserve the failed set separately, including any new selection and releases. Restore the complete saved set at its exact paths, including the original selection or its absence. Restore fleet settings. Verify launcher, version, service, HEADs, link, pair and records before restart. Never manufacture rollback evidence.

After an approved start, verify one lock holder, the [startup receipt and fresh polls](docs/reference.md#update) and publication on the expected build. Keep the saved set until the owner accepts the result.

## Change the Node path

For the same entry point, keep the old Node available. Drain and stop the service as above. Verify the launcher's owner and contents. Save it at an unused path. Run `./install` from the installed tree (`app` on a managed Mac), not a release. Verify the Node path, command resolution and version before restart. On failure keep the service stopped and restore the saved launcher with its Node. Do not edit the service to pin Node.
