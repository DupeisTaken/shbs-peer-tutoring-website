import { relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import timings from "./ci-shard-timings.json";

const durationsMs: Readonly<Record<string, number>> = timings.durationsMs;

function balanceGroup(
  items: { file: TestSpecification; path: string; weight: number }[],
  shardCount: number,
  shardIndex: number,
): TestSpecification[] {
  items.sort((a, b) => {
    if (a.weight !== b.weight) return b.weight - a.weight;
    // Use the same tie-break across runner locales and discovery orders.
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const buckets = Array.from({ length: shardCount }, () => ({
    weight: 0,
    files: [] as TestSpecification[],
  }));
  for (const item of items) {
    const lightest = buckets.reduce((best, next) =>
      next.weight < best.weight ? next : best,
    );
    lightest.files.push(item.file);
    lightest.weight += item.weight;
  }
  const selected = buckets[shardIndex - 1];
  if (!selected) throw new Error(`Invalid shard ${shardIndex}/${shardCount}`);
  return selected.files;
}

export class CiShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard;
    if (!shard) return files;

    const dbGroup: { file: TestSpecification; path: string; weight: number }[] =
      [];
    const nonDbGroup: {
      file: TestSpecification;
      path: string;
      weight: number;
    }[] = [];

    for (const file of files) {
      const path = relative(this.ctx.config.root, file.moduleId)
        .split(sep)
        .join("/");
      // The fallback rounds the observed 90th percentile up for new and renamed files.
      const durationMs = durationsMs[path] ?? timings.fallbackMs;
      // Include runner/import time and the sizing model's timing allowance.
      const weight =
        Math.ceil(durationMs * timings.executionMultiplier) +
        timings.perFileOverheadMs;
      const entry = { file, path, weight };
      if (file.project?.name === "integration-db") {
        dbGroup.push(entry);
      } else {
        nonDbGroup.push(entry);
      }
    }

    // Balance DB and non-DB phases independently so every shard finishes both
    // groupOrder: 0 (parallel non-DB) and groupOrder: 1 (DB) evenly.
    return [
      ...balanceGroup(nonDbGroup, shard.count, shard.index),
      ...balanceGroup(dbGroup, shard.count, shard.index),
    ];
  }
}
