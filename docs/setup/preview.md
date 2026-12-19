# Preview the next setup step

Run `limen doctor --setup` by itself, or `node bin/limen.ts doctor --setup` from a reviewed checkout. Read **Next** first. This alpha preview is offline and read only. It prints instructions, never runs them. Exit 0 means you got a preview, **not** that you can start the watch.

Use a fresh OS account and a private test repository for the [first run](../getting-started.md). `LOGIN` and `OWNER/REPO` are placeholders. Keep the watch stopped while you inspect the repository plan and the merged rules. An existing rule can survive `repo add` unchanged. The later `limen doctor --engine` check and real runs can cost money.

## What the preview knows

Each invocation reads local evidence again. It saves no progress. The two observations are independent, not an atomic snapshot.

| Local evidence | Next step |
| --- | --- |
| Both files absent | Check the tools. Absence does not prove that the launcher or Apps are new. Never overwrite an existing installation. |
| Machine configuration present but App entries absent, or an incomplete pair | Locate your [Apps](../github-apps.md) and check the missing roles before creating anything. |
| Both App entries present but no machine configuration | Confirm both installations on the test repository before previewing `repo add` without `--yes`. |
| Machine configuration and both entries present | Review the [configuration](../reference.md#configuration-of-a-machine) before choosing to run ordinary `limen doctor`. |
| Invalid or unknown input | Stop. Check the selected files, permissions and format privately. Do not start over. |

The preview looks for `config.json` and `apps.json` in `~/.config/limen` or, with an absolute `XDG_CONFIG_HOME`, in `$XDG_CONFIG_HOME/limen`. `LIMEN_CONFIG` selects only the machine file. Use the same environment as the intended watch. The preview does not inspect a live watch or infer its `--config` option.

`present` means the machine configuration parsed under the local rules or the App metadata lists distinct builder and reviewer identities. It says nothing about keys, installations, tools, network access, repository policy, sandbox operation or a working model. The preview never opens signing keys, displays configuration values, starts programs, calls GitHub or Pi, or writes files. Ordinary doctor checks can do more.

## Exit status

- **0**: Preview printed, including absent files or incomplete App entries.
- **1**: Unsupported platform (use macOS or Linux), invalid data, or a file the preview cannot safely inspect (`unknown`). Use regular, single-link `.json` files outside key folders, without symbolic links or `..` in the path. Limits: 256 KiB for the machine file, 64 KiB for App metadata.
- **2**: Usage error. No other arguments, including `--engine`, `--repo`, `--json` or a second `--setup`, are allowed. No checks run.
