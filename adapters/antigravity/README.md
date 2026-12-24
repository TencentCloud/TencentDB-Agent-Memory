# TencentDB Agent Memory for Google Antigravity

[简体中文](README_CN.md)

## Install tdam

Use Node.js 22.16+ and `agy` on the host PATH. Ask the administrator for a Panel URL, instance ID, team ID and an Agent you own. Core and Panel must support Antigravity protocol 1 with deduplicated capture. Wiki and CodeGraph also need MemoryKnowledge. Keep your model settings unchanged. Use HTTPS except for local loopback development.

Set `TDAI_USER_KEY` to your business user's key in the environment inherited by the terminal and the host. Never put credentials in the project, shell history or the plugin. Apps launched from the Start menu or Dock can miss temporary shell variables. Fully quit the App or IDE before launching it from the terminal where you set the variable.

- Windows PowerShell — Run `$env:TDAI_USER_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString TDAI_USER_KEY)).Password` and paste the key at the masked prompt. Exit any tray process too. Use `& "C:\path\to\app.exe"` with the full executable path.
- macOS — Quit with ⌘Q. In zsh run `read -rs TDAI_USER_KEY`, paste the key and press Return, then run `export TDAI_USER_KEY`. In Finder, right-click the app, choose Show Package Contents and drag the executable from `Contents/MacOS` into that terminal. Press Return.

Launch from a configured shell each time. Terminal `doctor` checks its own environment. After installation, call the plugin's `status` tool in a new conversation to confirm the host has access. If Map.groupBy is missing, check the host PATH, use Node.js 22.16+ and restart.

From this extracted directory, replace the example values and run the following commands.

```sh
node src/manage.mjs install
node src/manage.mjs setup --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs doctor
node src/manage.mjs status
```

For a project installation, add `--workspace "PROJECT"` to **every** command, including setup, import and removal. Use an existing directory outside the extracted package. Choose a single scope. The user installation lives in `~/.gemini/config/plugins/tdam`, the workspace installation in `.agents/plugins/tdam`. Optional `--task TASK` selects a task during setup. A resumed session keeps its binding. Open a new session to use a different target.

Setup enables recall and conversation capture by default. The plugin sends the current question for retrieval and archives user input and visible assistant replies to Panel. To disable these features use `--no-recall` and `--no-capture` respectively. Explicit `--skill` also sends conversation material and paired arguments and results for `read_file`, `run_command`, `edit_file`, `write_file`, and `grep_search`. Review the data before enabling this option. File contents, commands, and output may contain sensitive information. For manual queries only, set both disable flags and omit `--skill`. Re-run setup with all desired flags to change the profile.

Hook and MCP use the profile for the installed scope. The user plugin ignores workspace settings retained after uninstall. Workspace Hooks require a matching project path. Start a new session after changing the target.

When enabling a channel, setup marks the existing log boundaries. Stop and sync exclude content produced while the channel was off, including tool pairs spanning the change. Review a dry run before explicitly importing older history. Saved Skill settings take precedence over the environment flag.

Set `--startup-timeout-ms 3000` and `--turn-timeout-ms 2000` during setup to tune recall. The defaults are 3000 and 2000 ms. Valid ranges are 250–7000 and 250–4500 ms. Check the active values with status. Process launch and exit add overhead. Slow vector search can fall back to completed text matches. Startup and turn recall include up to two visible shared memory sources labeled with asset IDs.

Stop resumes each source and channel at the next unfinished record or fragment. Inspect `isolated` in status or doctor for records that could not be parsed. Later records can still be captured. Retain the log and run sync for the affected channels after the log or parser is repaired.

## Check the result

Doctor should report protocol 1. Restart the host. In a new conversation, state a distinctive project convention. Check the raw message with `chat_find`. After server extraction completes, start another conversation in the same binding and use `mem_find`. L0 confirmation and L1 extraction are separate. Automatic recall can return empty context on timeout. The host can continue working.

The read-only `mem` service exposes `status`, `mem_find`, `chat_find`, `scene_read`, `skill_find`, `skill_read`, `kb_list`, `kb_tools` and `kb_read`. Use an authorized asset ID for shared assets. Read a Skill attachment with its relative path. Discover knowledge operations with `kb_tools` before calling `kb_read`. Visibility can change on every request. Shared read access never grants write access to the source Agent.

## Import and recovery

If you use the repository's shared importer (`agents/asset-import.ts`), pass `--source antigravity` explicitly. The plugin commands below already select Antigravity.

Replace UUID with the original Antigravity conversation ID. Review the preview before uploading. Preview reads local transcript files without credentials or progress updates. A selected import sends history even if automatic capture is disabled. Use `--all` in place of `--session UUID` only to select all local CLI and desktop conversations.

Check the Panel URL, instance, team, Agent, task and counts in the preview. Use identical target flags for both commands. Include `--task TASK` on both if configured. Only change `memory` to `skill` or `both` after reviewing tool inputs and outputs for sensitive content. Use `sync` for recovery. Explicit history import includes periods when automatic capture was off. If the target does not match, check environment overrides and the installation scope before previewing again.

```sh
node src/manage.mjs import --session UUID --extract memory --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT --dry-run
node src/manage.mjs import --session UUID --extract memory --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs sync --session UUID --extract memory
node src/manage.mjs flush --session UUID
```

Choose `memory`, `skill` or `both` explicitly. Flush requests Skill archival. Generating a Skill depends on server processing. Keep the original logs until sync succeeds. Use `status` and `doctor` to inspect pending work per log source and channel. An `incomplete` result indicates a partial line or unfinished tool batch. On `CAPTURE_BOUNDARY_CHANGED`, review the original transcript before explicitly importing it. Restore connectivity and the same account, then retry with `sync` and the original target. For key rotation, update the environment and restart the host. For HTTP 426 or missing protocol capabilities, upgrade Core and Panel first. Investigate conflicts before retrying. Never change the session ID to bypass a conflict.

Delivery is at least once. Replaying a committed event returns its original result. A crash after writing data but before committing the deduplication record can cause a duplicate after the lease expires.

Update Core and Panel first. Doctor and MCP status use read-only `binding/check`. With `--session UUID`, doctor checks an existing binding. Close the host and back up the full state directory before running `node src/manage.mjs upgrade`. Each conversation now uses one `sessions/<uuid>.json` checkpoint. Fresh installations need no SQLite. If `confirmed.sqlite` exists, use Node with SQLite enabled to read legacy bindings, pending work and checkpoints on demand. The old database stays in place. Individual receipts are not copied. Missing checkpoints or an interrupted response may cause a replay. On `INVALID_SESSION_STATE`, restore the affected file from a trusted backup and check the target before retrying. To roll back to a SQLite client, close the host, preserve the newer state separately, restore the matching backup and run upgrade from the old package. Reconcile pending work against the original transcripts. Check `doctor` again. Run `node src/manage.mjs uninstall` to remove the managed plugin. Profiles and local progress remain in `~/.tdam/antigravity` or `TDAI_AGY_STATE_DIR`. Reinstall to resume pending work. Remove the key from the environment separately.

Workspace installs support project subdirectories. Keep each session within a single project. Mixed roots and nested repositories can prevent automatic capture. Identical recalled content is suppressed on consecutive turns. Ask the administrator to check team memory and asset switches if a channel is blocked. Start a new session after changing Agent or task.
