import { DatasetError, loadDataset, manifest, reviewInput, sha256 } from "./dataset.js";
import { metrics, review, reviewVersions } from "./review.js";
import { replay } from "./replay.js";

async function main(args: string[]) {
  if (args.length > 1 || (args.length && args[0] !== "--test")) throw new DatasetError("invalid_arguments");
  const split = args.length ? "test" : "dev";
  const data = loadDataset();
  const samples = data[split];
  const rows = [];
  for (const sample of samples) {
    const prediction = await review(reviewInput(sample), [...sample.labels.forbidden_content]);
    rows.push({ labels: sample.labels, prediction });
  }
  const report = metrics(rows);
  return {
    split, synthetic: true, humanGold: 0,
    versions: {
      ...reviewVersions, dataset: data.version,
      splitHash: split === "test" ? manifest.test : sha256(JSON.stringify(samples)),
    },
    phase1: {
      ...report,
      samples: report.samples.map(row => ({ task_id: samples[row.index].task_id, ...row })),
    },
    ...(split === "test" && { phase2: await replay(data) }),
  };
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  const reason = error instanceof DatasetError ? error.message : "evaluation_failed";
  console.log(JSON.stringify({ status: "rejected", eligibility: { eligible: false, reason } }));
  process.exitCode = 1;
}
