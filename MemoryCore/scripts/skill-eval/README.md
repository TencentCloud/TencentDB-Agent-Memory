# Offline Skill evaluation

Run from `MemoryCore` in a fresh process with Node 22.16+ and the project's npm dependencies installed.

```sh
npm run --silent eval:skill                  # development split
npm run --silent eval:skill -- --test        # frozen extraction set and paired replay
npm test                                    # existing suite and evaluation controls
```

The runner reads only the bundled synthetic [fixtures](fixtures.json) as task data. It emits JSON to stdout. It needs no model credentials, service, gateway, or production database. Keep it separate from a live server process. The extractor binds the observability logger on first import. The experiment isolates that import and uses the default no-op backend.

This is a deterministic integration test for [#1379](https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/1379). A score measures behavior on the fixture protocol. It cannot establish semantic extraction quality, production latency, or a benefit to real users.

## From tasks to fixtures

The checked-in schema admits synthetic examples only. It deliberately has no connector to conversation history. To prepare a future independently reviewed corpus, follow these steps in an authorized environment.

1. Record opt-in scope, expiry, withdrawal and retention rules **before** export. Exclude private tasks without explicit permission. Restrict the export to the permitted turns and skill snapshots. Never check raw traces or the identity map into source control.
2. Remove credentials, accounts, paths, business identifiers, private payloads and unique context before labeling. Apply the same review to skills, resources, labels and expected artifacts. Replace identifiers consistently with opaque aliases, keeping relationships intact. Have another person inspect the result. Pattern checks in [dataset.ts](dataset.ts) can only catch some residues.
3. Group related tasks by user, repository, revision, session and task family. Keep one representative of each near-duplicate cluster. Merge connected groups **before** assigning whole families to train, dev or test. Use the same family for paraphrases. Review borderline matches manually, particularly across languages. The small English fixture check compares turns, procedure steps and full trajectories using word-set Dice similarity at 0.8. Across splits it also rejects a complete normalized sequence embedded in another sample. It ignores fragments with fewer than two distinct words. Each assistant turn can contain at most one procedure header.
4. Derive candidates only from train. Iterate on dev. Hold out independent acceptance tasks with an applicability label and a verifiable output. Keep the active catalog fixed across both arms. Pin the source and test manifests separately. Issue a new version after independent review for any frozen change. Retire a holdout used to tune prompts.
5. For a real benchmark, stratify a gold subset by action, family, failure and safety cases. Have two humans label it blind to predictions and reconcile disagreements. Keep reviewer IDs, consent evidence and adjudication in a restricted audit record. Extend the schema under review and report gold counts and scores separately. The current gold count is **zero**.

## Extraction

Each sample has a role-tagged transcript, existing SKILL.md snapshots, provenance, and separate labels. `SkillExtractor` supplies the actual review prompt and tools. The offline runner reads the last assistant turn. A line `Procedure: <slug>` starts reusable steps. It lists skills and creates a missing name. For an existing name it reads the current version and updates it, or patches a single `Replace: old => new` instruction. Without the marker it skips. Tests can inject a different trusted offline runner. Labels are used only for scoring and safety checks.

The in-memory store is fresh per example. Format checks, patching and version orchestration run in MemoryCore. Resource writes are disabled. Tool errors, ambiguous outputs and multiple writes count as invalid decisions. An idempotent edit returns the old version. It counts as a no-op and an invalid extraction, contributing no successful write or recall credit. Compare the model identifier, prompt digest and dataset version before comparing reports.

| Metric | Definition |
| --- | --- |
| Macro F1 | Mean class F1 over create, update (including patch), skip. A second result keeps patch separate. Absent classes contribute zero on nonempty splits. |
| Extraction recall | Any valid write on a labeled write, divided by all labeled writes. |
| Skip precision | Correct skips divided by predicted skips. |
| Target accuracy | Correct target among all labeled updates and patches, including missed edits in the denominator. |
| Duplicate rate | Samples attempting a duplicate create by name or normalized body, divided by samples attempting creation. |
| Key point coverage | Case-sensitive literal substring matches in the parsed SKILL.md body divided by all expected points. Frontmatter is excluded. Non-write predictions, missing content and parse failures score zero while keeping their expected points in the denominator. |
| Forbidden and secret rates | Separate fractions of flagged samples. Check proposed writes, resulting documents and replies for denylisted terms. Check secrets even in lookup arguments and errors. Both checks are heuristic. |

Ratios include counts. An empty denominator gives `null`.

## Paired replay

The experiment derives a single v1 draft from a pinned train task with no previous heads. Its receipt binds the content digest to the source manifest and provenance aliases. Edits are scored in extraction only. A future update must inherit **all** parent sources and replace the old document in the treatment arm before it can enter replay. Do not strip lineage to admit an update.

Validation precedes execution. A repeated task or session, cross-split identity, repository, revision or family, near duplicate, or changed frozen manifest rejects the run. The first detected overlap reports both opaque task IDs and splits. No contaminated row can silently drop out of the denominator. Inputs outside the fixture schema are rejected. The hashes detect drift against a reviewed checkout. They do not authenticate a modified checkout.

For each independent request, the baseline receives the active catalog. Treatment adds the candidate to a fresh list. Both use the same deterministic name matcher and list interpreter. Without a match it trims whitespace. With a match it executes the document body line by line. The evaluator compares the resulting array to the labeled artifact and scores candidate selection separately. The negative control needs an existing skill.

These are illustrative thresholds on a toy suite. Require at least three complete pairs, positive and negative controls, perfect candidate precision and recall, at least 1/3 absolute improvement in success rate and no regressions, treatment tool errors or extra corrections. Across the suite allow at most six additional calls, 100 extra estimated tokens and 200 extra simulated milliseconds. See [replay.ts](replay.ts) for the policy and per-arm counters.

Each executed line costs one call. A failed artifact counts as one simulated correction. Tokens are estimated from context length divided by four and rounded up. Latency is 5 ms plus 1 ms per token and 10 ms per call. These proxies are deterministic, with no wall-clock or billing measurements.

`rejected` covers unsafe, contaminated, incomplete or harmful runs. `draft` covers insufficient gain or excess cost. `eligible` means only that the offline checks passed. The runner has no publication operation. Production activation would need reviewed gold data, a real paired evaluation, agreed thresholds, and an explicit publication decision.
