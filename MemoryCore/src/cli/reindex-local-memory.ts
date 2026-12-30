import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import type { EmbeddingConfig } from "../config.js";
import { createEmbeddingService } from "../core/store/embedding.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { loadGatewayConfig } from "../gateway/config.js";

const usage = `reindex-local-memory --config <gateway.yaml|json> --data-dir <dir> [--allow-model-change]

Re-embed all L1 memories and L0 messages in <dir>/vectors.db.
Stop writers and back up the directory first. The configured embedding
provider receives the stored texts and may charge for each request.

  --allow-model-change  Allow dropping indexes with different or unknown
                        provider, model or dimensions.
  -h, --help            Show this help.`;

function isHttpUrl(value: string): boolean {
  const url = URL.parse(value);
  return !!url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

function readEmbedding(configPath: string): EmbeddingConfig {
  // The gateway falls back to searching the working directory for a missing file.
  if (!statSync(configPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Expected an existing Gateway configuration file at --config.");
  }
  process.env.TDAI_GATEWAY_CONFIG = resolve(configPath);
  const { deployMode, memory } = loadGatewayConfig();
  if (deployMode !== "standalone" || memory.storeBackend !== "sqlite" ||
      (process.env.STORE_MODE && process.env.STORE_MODE !== "sqlite")) {
    throw new Error("Only standalone SQLite stores are supported.");
  }

  const { embedding } = memory;
  const { enabled, provider, apiKey, model, dimensions, baseUrl, proxyUrl } = embedding;
  if (!enabled || !provider.trim() || ["none", "local"].includes(provider) ||
      !apiKey.trim() || !model.trim() || !Number.isSafeInteger(dimensions) || dimensions <= 0 ||
      !isHttpUrl(baseUrl) || (provider === "qclaw" && !isHttpUrl(proxyUrl ?? ""))) {
    throw new Error("Check memory.embedding in --config. Enable a provider and set baseUrl, apiKey, model and positive integer dimensions.");
  }
  return embedding;
}

// VectorStore opens databases for writing and init() can drop both vector tables.
// Check the source columns and record totals independently of its best-effort readers.
function inspectDatabase(path: string, config: EmbeddingConfig, allowModelChange: boolean) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("The --data-dir directory must contain an existing vectors.db file.");
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const l1 = db.prepare("SELECT count(*) AS n FROM (SELECT record_id, content, updated_time FROM l1_records)").get()!;
    const l0 = db.prepare("SELECT count(*) AS n FROM (SELECT record_id, message_text, recorded_at FROM l0_conversations)").get()!;
    if (!allowModelChange) {
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embedding_meta'").get();
      const row = hasMeta && db.prepare("SELECT value FROM embedding_meta WHERE key = 'embedding_provider_info'").get();
      const saved = row && JSON.parse(String(row.value));
      const wouldReplace = saved
        ? saved.provider !== config.provider || saved.model !== config.model || saved.dimensions !== config.dimensions
        : !!db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('l1_vec', 'l0_vec')").get();
      if (wouldReplace) {
        throw new Error("Cannot match the embedding settings to vectors.db. Check the target or pass --allow-model-change to replace the old indexes.");
      }
    }
    return { L1: Number(l1.n), L0: Number(l0.n) };
  } finally {
    db.close();
  }
}

async function rebuild(path: string, config: EmbeddingConfig, allowModelChange: boolean): Promise<number> {
  const totals = inspectDatabase(path, config, allowModelChange);
  const embedding = createEmbeddingService(config);
  const store = new VectorStore(path, config.dimensions);
  try {
    store.init(embedding.getProviderInfo());
    if (store.isDegraded()) {
      throw new Error("Could not initialize SQLite vector tables. Check sqlite-vec and database permissions.");
    }
    console.log(`Rebuilding ${path} (L1=${totals.L1}, L0=${totals.L0})`);
    let firstFailure: string | undefined;
    // init() persists the new configuration before any vectors are written.
    // A manual retry must run even when needsReindex is already false.
    const { l1Count, l0Count } = await store.reindexAll(async (text) => {
      let vector: Float32Array;
      try {
        vector = await embedding.embed(text);
      } catch (err) {
        // Provider errors may include request text or credentials in the response body.
        const status = err instanceof Error && "httpStatus" in err ? err.httpStatus : undefined;
        firstFailure ??= typeof status === "number" ? `Embedding request failed (HTTP ${status}).` : "Embedding request failed.";
        throw err;
      }
      if (vector?.length !== config.dimensions || !vector.every(Number.isFinite) || vector.every(v => v === 0)) {
        firstFailure ??= "Expected a nonzero embedding with the configured dimensions.";
        throw new Error(firstFailure);
      }
      return vector;
    }, (done, total, layer) => {
      if (done % 100 === 0 || done === total) console.error(`${layer} processed ${done}/${total}`);
    });
    if (l1Count > totals.L1 || l0Count > totals.L0) {
      throw new Error("The source changed during the rebuild. Stop writers and rerun the command.");
    }
    console.log(`L1: succeeded=${l1Count} failed=${totals.L1 - l1Count}`);
    console.log(`L0: succeeded=${l0Count} failed=${totals.L0 - l0Count}`);
    if (l1Count !== totals.L1 || l0Count !== totals.L0) {
      console.error(firstFailure ?? "Rebuild incomplete. Check database access and rerun the command.");
      return 1;
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function main(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        config: { type: "string" },
        "data-dir": { type: "string" },
        "allow-model-change": { type: "boolean", default: false },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(usage);
      return 0;
    }
    if (!values.config || !values["data-dir"]) throw new Error(usage);

    const config = readEmbedding(values.config);
    const path = resolve(values["data-dir"], "vectors.db");
    return await rebuild(path, config, values["allow-model-change"]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : "Reindex failed");
    return 1;
  }
}
