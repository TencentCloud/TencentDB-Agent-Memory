#!/usr/bin/env python3
"""Offline-only exporter for L1 shadow-gate profiles. No network or LLM usage."""
import argparse
import collections
import json
import math
from pathlib import Path

import numpy as np
import sklearn
from scipy.stats import beta
from sklearn.ensemble import HistGradientBoostingClassifier

GRID = [0, .001, .002, .005, .01, .02, .03, .05, .075, .1, .15, .2, .25,
        .3, .4, .5, .6, .7, .8, .9, .95, .975, .99]


def load(path, split):
    raw = json.loads(Path(path).read_text())
    rows = raw[split] if isinstance(raw, dict) else raw
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"{split} requires nonempty labeled rows")
    for row in rows:
        if not isinstance(row['subject'], str) or not row['subject'].strip() or row['label'] not in (0, 1):
            raise ValueError('Each row requires a grouping subject and binary label')
        if row['label'] and not row['gold']:
            raise ValueError('Positive rows require the actual historical gold record ID')
        seen = set()
        for candidate in row['features']:
            values = candidate['features']
            if len(values) != 20 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in values):
                raise ValueError('Expected 20 finite features in the documented order')
            if candidate['id'] in seen or candidate['gold'] != int(bool(row['label']) and candidate['id'] == row['gold']):
                raise ValueError('Duplicate candidate or inconsistent gold label')
            seen.add(candidate['id'])
    return rows


def scope_group(row):
    return row['subject'].strip().casefold()


def assess(rows, sorted_scores, threshold, top_k, batch_size):
    chosen = [[id_ for id_, score in scores if score >= threshold][:top_k] for scores in sorted_scores]
    misses = collections.defaultdict(bool)
    for row, candidates in zip(rows, chosen):
        if row['label']:
            misses[scope_group(row)] |= row['gold'] not in candidates
    n, miss = len(misses), sum(misses.values())
    upper = 1.0 if n == 0 or miss == n else float(beta.ppf(1 - .05 / len(GRID), miss + 1, n - miss))
    return (sum(any(chosen[i:i + batch_size]) for i in range(0, len(chosen), batch_size)),
            sum(map(len, chosen)), sum(bool(c) for c in chosen)), n, miss, upper


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--train', required=True, nargs='+', help='JSON arrays or objects with train rows')
    ap.add_argument('--cal', required=True, help='Independent JSON array or object with cal rows')
    ap.add_argument('--provider', required=True)
    ap.add_argument('--model', required=True)
    ap.add_argument('--dimensions', required=True, type=int)
    ap.add_argument('--scope-fingerprint', required=True)
    ap.add_argument('--scope-size', required=True, type=int)
    ap.add_argument('--top-k', type=int, default=5)
    ap.add_argument('--batch-size', type=int, default=4)
    ap.add_argument('--risk-budget', type=float, default=.025)
    ap.add_argument('--output', required=True)
    args = ap.parse_args()
    if not 0 < args.risk_budget <= .025 or not 0 < args.scope_size <= 2048 or not 0 < args.top_k <= 20 or not 0 < args.batch_size <= 20 or args.dimensions < 1:
        ap.error('Risk budget or profile geometry is outside supported shadow bounds')
    if len(args.scope_fingerprint) != 64 or any(c not in '0123456789abcdef' for c in args.scope_fingerprint):
        ap.error('Scope fingerprint must be the 64 lowercase hex character scope hash')
    training = [row for path in args.train for row in load(path, 'train')]
    calibration = load(args.cal, 'cal')
    if {scope_group(r) for r in training} & {scope_group(r) for r in calibration}:
        raise ValueError('Training/calibration groups overlap')
    X = np.asarray([c['features'] for r in training for c in r['features']])
    y = np.asarray([c['gold'] for r in training for c in r['features']])
    if set(y.tolist()) != {0, 1}:
        raise ValueError('Training requires both positive and negative candidate labels')
    estimator = HistGradientBoostingClassifier(max_iter=100, max_leaf_nodes=15, max_depth=4,
        min_samples_leaf=30, l2_regularization=2, random_state=20261225).fit(X, y)
    sorted_scores = []
    for row in calibration:
        cs = row['features']
        ps = estimator.predict_proba(np.asarray([c['features'] for c in cs]))[:, 1] if cs else []
        sorted_scores.append(sorted(zip((c['id'] for c in cs), ps), key=lambda x: -x[1]))
    safe = []
    for threshold in GRID:
        cost, n, missed, upper = assess(calibration, sorted_scores, threshold, args.top_k, args.batch_size)
        if upper <= args.risk_budget:
            safe.append((cost, threshold, n, missed, upper))
    if not safe:
        raise SystemExit('No certified threshold under the requested risk budget; no profile exported')
    _, threshold, n, missed, upper = min(safe)
    trees = [[[int(node['feature_idx']), float(node['num_threshold']), int(node['left']), int(node['right']),
               float(node['value']), bool(node['is_leaf'])] for node in stage[0].nodes]
              for stage in estimator._predictors]
    # This uses sklearn private numeric tree fields, so validate on a held-out replay after every version change.
    profile = dict(version='l1-hgb-20-v1', backend='sqlite', provider=args.provider, model=args.model,
        dimensions=args.dimensions, scopeFingerprint=args.scope_fingerprint, scopeSize=args.scope_size,
        topK=args.top_k, batchSize=args.batch_size, threshold=threshold, riskBudget=args.risk_budget,
        calibration=dict(positiveGroups=n, missedGroups=missed, upper95=upper),
        estimator=dict(intercept=float(estimator._baseline_prediction[0, 0]), trees=trees),
        calibrationMethod=dict(sklearn=sklearn.__version__, alpha=.05, gridSize=len(GRID)))
    Path(args.output).write_text(json.dumps(profile, allow_nan=False, separators=(',', ':')) + '\n')
    print(f'Exported shadow-only profile: threshold={threshold}, groups={n}, missed={missed}, adjusted upper={upper:.5f}')


if __name__ == '__main__':
    main()
