# Experimental L1 relevance gate (shadow-only)

L1 conflict detection recalls candidates and gives them to the judgment LLM. RRF is a ranking score, not a cross-encoder calibrated relevance threshold. A single fixed cosine cutoff also cannot combine lexical and score-distribution signals. The experimental shadow gate estimates candidate relevance using histogram gradient-boosting trees and separately calibrates an operating threshold with a one-sided, Bonferroni-corrected Clopper–Pearson risk bound.

**No default behavior or writes change.** This feature evaluates the proposed candidate shortlist next to the original, runs the original LLM prompt regardless, and reports only aggregate candidate counts and disagreement with the LLM's original decisions. The latter are not gold labels. There is no claim of actual token savings in shadow mode. Native hybrid and non-SQLite backends are out of scope; no automatic model download or training occurs in the server.

## Offline calibration

Train on labeled historical/new-record pairs grouped by independent entity. Use a disjoint labeled calibration set. Test on a third independent set. The risk event is a positive group's actual gold historical record missing from any of its final proposed candidate lists (including retrieval misses). Among feasible thresholds, minimize the number of routed batches, then candidate count, then routed records. If no threshold satisfies the budget, do not enable the profile. The confidence bound is conditional on the calibration population and exchangeability; it does not guarantee an arbitrary deployment or changing memory distribution. No model or example user data is bundled.

The offline exporter (`scripts/calibrate-l1-shadow-gate.py`) requires Python with NumPy, SciPy and scikit-learn. It consumes arrays of rows with `subject` (independent group), `label` (binary update/new), `gold` (old record ID for positive rows), and `features` (array of `{id, features: number[20], gold: 0|1}`). The ordered features are: vector and BM25-derived scores (missing -1), reciprocal source ranks, RRF score, first vector and FTS scores, gap from first in each leg, first-to-second gaps, query/candidate token Jaccard, scoped IDF-weighted query coverage, candidate coverage and Jaccard, common-token count, both token counts, dual-source indicator, token-count difference. Missing ranks are zero; missing per-source gaps are one. IDF uses `log((1+N)/(1+df))+1` on the isolated historical corpus, with the repository tokenizer. Build evaluation rows from the same `gateFeatures` function for your actual deployment; no test labels should influence calibration. The exporter does not create labeled datasets.

Example invocation:

```sh
python scripts/calibrate-l1-shadow-gate.py --train train.json --cal calibration.json \
  --provider YOUR_PROVIDER --model YOUR_EMBEDDING_MODEL --dimensions 384 \
  --scope-fingerprint YOUR_SCOPE_SHA256 --scope-size 768 --top-k 5 --batch-size 4 \
  --risk-budget 0.025 --output /absolute/path/to/profile.json
```

`gateScopeFingerprint` hashes a JSON array in the exact order `[teamId, userId, agentId, sessionId, taskId, sessionKey]`, replacing undefined values with `null`. Create it locally; do not share customer content, profile files or scope identifiers in an issue/PR. Calibration rows should match the configured provider, model, dimensions, corpus and batch geometry. The script stores the fitted numeric tree ensemble (no pickle) and sklearn version; validate prediction parity when changing library versions.

## Opt-in monitoring

Set `embedding.conflictRecallShadowProfile` to the absolute path. Omit it to disable. The configured model, scope fingerprint, corpus size, batch size and top-K must agree exactly, or the code silently retains legacy behavior. The bounded, scoped SQLite snapshot is capped at 2,048 records and two million characters. Missing or unsupported evidence, stale candidate content, malformed profiles and most failures produce no shadow decision. No extra corpus I/O occurs when the setting is absent. An empty FTS return may hide a backend error; this is one reason the feature is shadow-only.

Use debug-level aggregate metrics `baselineCandidates`, `proposedCandidates`, `proposedDirectStore`, `baselineNonStore`, `omittedJudgedTargets`, and `directStoreDisagreement`. These are diagnostic estimates only. Do not enable an active write gate based solely on benchmark results or the original LLM's judgments; validate across real multi-turn writes, user language, database sizes, changes in distribution, wrong updates, merges and user-defined risk tolerances first.
