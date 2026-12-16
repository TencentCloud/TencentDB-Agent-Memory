# Google Antigravity memory plugin

[简体中文](README_CN.md) · [Tested clients and limitations](acceptance.zh-CN.md)

Use `tdam` to recall project decisions and search conversations, Skills and team documents while keeping your existing model settings. Start with the local `agy` CLI. The desktop App and standalone IDE still need end-to-end verification. Hosted Remote Agent is outside the supported scope.

## Connect through Panel

1. Ask your administrator for a trusted HTTPS Panel, a team and an Agent you own. Use Node.js 22.16 or later and install `agy`. Only upgrades with a legacy `confirmed.sqlite` file require SQLite support. Check both with `node --version` and `agy --version`.
2. Open **Getting Started → Quick Setup → Native plugin (Antigravity)** in Panel. Download the ZIP or request it from your administrator. Extract it outside the project and run all commands from the folder containing `plugin.json`.
3. Choose **Workspace** for a single project or **User** for your account. Run the generated `install` command. For a workspace, replace `"PROJECT"` in every command with the quoted absolute project path. Use only one scope per project.
4. From **API Key**, get your personal user key. Set `TDAI_USER_KEY` in the terminal that will launch Antigravity. Keep it out of commands, prompts and project files. The ZIP includes platform-specific instructions in `README.md`. Desktop processes launched from the Start menu or Dock may miss temporary variables. Fully quit the host, then launch its executable from the configured terminal.
5. Under **Connect your IDE**, verify Panel, instance and team. Select your Agent and optional task. Before running `setup`, choose which data you can send. Run `doctor` to verify protocol 1 and `status` to confirm installation and check the effective Agent and task. Environment variables can override saved settings.

**Data sharing**  By default, the plugin sends your question to retrieve relevant context and saves user messages and visible replies. Add `--no-recall --no-capture` to `setup` for manual queries only. Skill collection is separate. Add `--skill` only if you can share tool arguments and outputs, including file contents. Repeat all desired options when reconfiguring.

## Verify in two conversations

Open the configured project and call the `status` tool in a new conversation. With capture enabled, tell the assistant a unique project convention. Ask it to find the original message with `chat_find`. Once the service has extracted the memory, start another conversation under the same Agent and task. Ask about the convention without giving the answer, then verify it with `mem_find`. Extraction is asynchronous. Start a new conversation after changing targets.

For authorized documents, ask the assistant to use `kb_list`, then `kb_tools`, then `kb_read`. Shared assets grant read access. Writes go to your own Agent.

## Import history

Under **Import history**, select the same scope, Agent and task. Enter the local conversation UUID without the `agy-` prefix. Workspace scope chooses the profile. Your computer can hold logs from multiple projects, so verify the selected conversation first.

Use **Chat Memory** for conversations only. Explicit import includes selected history from periods when automatic capture was off. Run the command ending in `--dry-run`. It reads local logs without uploading. Check the returned `target`, session and counts. Keep all destination flags in the write command, including `--task` if applicable. On `TARGET_MISMATCH`, correct the profile or environment and preview again.

If an import fails, preserve the original logs and repeat that import with the original identity and target. Ordinary synchronization skips paused periods. Committed events are deduplicated, though a crash after storage and before confirmation can cause a duplicate. For upgrades, stop the host, back up `~/.tdam/antigravity` or your custom state directory and run the original install command from the new ZIP with `upgrade` in place of `install`. Use `uninstall` to remove the plugin while retaining local progress.

[Administrator setup](../../INSTALL.md#native-google-antigravity-integration)
