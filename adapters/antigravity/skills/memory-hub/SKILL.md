---
name: memory-hub
description: >-
  Query and leverage TencentDB Agent Memory assets (Chat Memory L0-L3, Skills,
  Wiki, and CodeGraph) via the tencentdb-agent-memory MCP tools. Use when the
  user asks about team conventions, historical decisions, cross-repository code
  dependencies, or managing their Memory Hub binding.
---

# TencentDB Agent Memory Hub Workflow

Use the `tencentdb-agent-memory` MCP server to access the team's four memory asset layers directly without routing model traffic through a proxy.

## 1. Check connection and binding
Call `memory_status` to confirm connectivity to MemoryCore (`:8420`) and MemoryKnowledge (`:8424`), and to verify the active `team_id`, `agent_id`, `user_id`, and `task_id` resolved from `user_key` (Agent Loadout) or local configuration.

## 2. Recall Chat Memory (L0-L3)
- Call `memory_core_read` to inspect the bound agent's L3 persona/core profile.
- Call `memory_scenarios_list` and `memory_scenario_read` to browse structured L2 topic summaries.
- Call `memory_search` to query L1 atomic memories with a focused keyword or natural-language query.
- Call `memory_conversations_search` when exact phrasing from raw L0 transcripts is needed.

## 3. Load Team Skills
- Call `skill_search` with a task description or keyword to discover relevant team skills.
- Call `skill_get` (with `skill_id` or `skill_name`) to load the full `SKILL.md` procedure before executing the workflow.

## 4. Query Wiki & CodeGraph (`MemoryKnowledge`)
1. Call `knowledge_list` to enumerate bound or team-scoped `wiki-*` and `cg-*` resources.
2. Call `knowledge_tools_list` with a `knowledge_id` to inspect supported read-only tools and their parameters.
3. Call `knowledge_tool_call` with `{ knowledge_id, tool_name, params }`:
   - **Wiki**: `search`, `list_pages`, `read_page`, `get_graph`, `get_info`
   - **CodeGraph**: `explore` (preferred first call for understanding code), `search`, `callers`, `callees`, `impact`, `node`, `files`
