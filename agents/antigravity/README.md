# Native Google Antigravity integration

[简体中文](README_CN.md) · [Package manual](../../adapters/antigravity/README.md) · [Test results by host](acceptance.zh-CN.md)

Local App, standalone IDE and `agy` CLI use the host's existing model connection. Hooks and the read-only MCP service talk to Panel with a business user's key. Hosted Remote Agent is outside this integration's scope. See the test results for which hosts ran the current ZIP and which were tested by replay.

## Connect through Panel

1. Back up metadata and conversation storage. Upgrade Core, then the Panel backend to native protocol 1 with `capture/append`. Deploy the web guide last. Wiki and CodeGraph need MemoryKnowledge. Use a team you belong to and an Agent you own.
2. Install Node.js 24 and `agy`. Choose Antigravity in the panel guide. Extract `tdam-0.2.0.zip` outside the target project. Set `TDAI_USER_KEY` for both the terminal and host. Keep credentials out of commands, prompts and project files.
3. Pick one scope. Check the displayed Panel origin, instance and current team, then select your Agent. Use HTTPS except for loopback HTTP during development. Run the generated commands from the extracted folder. For example, replace PROJECT with an existing absolute path and fill in your four target values.

```sh
node src/manage.mjs install --workspace "PROJECT"
node src/manage.mjs setup --workspace "PROJECT" --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs doctor --workspace "PROJECT"
node src/manage.mjs status --workspace "PROJECT"
```

Omit `--workspace "PROJECT"` throughout for user-wide installation. Uninstall workspace copies before switching to a user installation. The global installer cannot discover every project. Environment overrides for the Panel, service, team, Agent or task take precedence over saved settings. Add `--task TASK` at setup to select a task. Expect protocol 1 and an installed status.

User-wide Hooks and MCP ignore profiles retained after workspace uninstall. Workspace installations use the project profile. Each channel starts at activation. Stop and sync skip content recorded while that channel was off. Preview an explicit import to include it. Both import commands default to conversation history only.

## Check permissions and memory

Restart the host. By default Hooks retrieve context with the current question and archive user messages and visible replies. For manual queries only, add `--no-recall --no-capture` at setup. Optional `--skill` capture sends paired arguments and results for file reads, writes, edits, searches, and command execution. Review this data before enabling it. Commands and output may contain sensitive information.

In session A, give the project a distinctive convention. Check the raw message with `chat_find`. After Core extraction, ask about the convention in a new session B under the same target. Verify with `mem_find`. If you see only raw messages, check worker progress, thresholds and model availability. Start a new session when switching targets or users.

Use `status` for capabilities, `scene_read` for a scene, `skill_find` and `skill_read` for Skills and attachments. Discover authorized tools with `kb_list` and `kb_tools`. Call `kb_read` with an asset ID, tool and parameters, for example `read_page` with `{"refs":["guide.md"]}` or `callers` with `{"symbol":"chooseColor"}`. Shared assets can be read until access is revoked. Writes require ownership of the target Agent.

## Import, recover and roll back

Run the following from the extracted folder. Add the workspace option when applicable. UUID is the original conversation ID. Review the preview before sending anything.

```sh
node src/manage.mjs import --session UUID --extract both --dry-run
node src/manage.mjs import --session UUID --extract memory
node src/manage.mjs import --session UUID --extract skill
node src/manage.mjs sync --session UUID --extract memory
node src/manage.mjs flush --session UUID
```

The repository command is `node agents/asset-import.ts --source antigravity --sessions UUID --extract memory --dry-run`. Use `--skills-dir DIR` separately to preview standalone Skill directories. Preview requires no key and updates no checkpoints. A nonzero exit signals an error. Check the summary and retain transcripts until both channels are confirmed. A partial final line or a background task can remain in `status.pending`. Retry with the same account, binding and session. Replaying committed events returns their original results. A crash between data persistence and deduplication commit can cause a duplicate after lease expiry. Flush requests archival. Skill generation is asynchronous.

On 401 rotate the key for the original account and restart the host. On 403 check membership, ownership and asset bindings. On 426 update Core and Panel. Investigate conflicts against the original profile and log. Preserve local state and the previous ZIP. Use `node src/manage.mjs upgrade` from the new package. Local state migrates to SQLite schema version 3. Before rolling back to a version 1 or 2 client, stop the host, keep a separate copy of the new state, restore the earlier backup, run upgrade from the old package and reconcile pending work against the logs. Run doctor again. Roll back the web guide, plugin, Panel backend and Core in that order, retaining bindings and deduplication records. Uninstall keeps profiles and progress in `~/.tdam/antigravity` or `TDAI_AGY_STATE_DIR`. Remove the key from the environment separately.
