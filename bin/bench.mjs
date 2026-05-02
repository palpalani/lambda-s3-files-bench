#!/usr/bin/env node
// Benchmark driver. Run from your laptop, not Lambda.
//
// Required env:
//   STACK_NAME   — SAM stack name (default: lambda-s3-files-bench)
//   AWS_REGION   — AWS region (or whatever the SDK picks up from your config)
// Optional env:
//   N            — number of runs (default 200)
//   SPACING_MS   — wall-clock spacing between run starts (default 2000)
//   DEADLINE_MS  — Reader timeout per run (default 180000)
//   PAYLOAD_BYTES — Writer payload size (default 256)
//
// Output: out/bench-<UTC-timestamp>.csv with columns
//   run_id,written_at,first_read_at,delay_ms,attempts,succeeded

import { mkdirSync, createWriteStream, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LambdaClient,
  InvokeCommand,
} from '@aws-sdk/client-lambda';
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const STACK_NAME = process.env.STACK_NAME ?? 'lambda-s3-files-bench';
const N = Number(process.env.N ?? 200);
const SPACING_MS = Number(process.env.SPACING_MS ?? 2000);
const DEADLINE_MS = Number(process.env.DEADLINE_MS ?? 180000);
const PAYLOAD_BYTES = Number(process.env.PAYLOAD_BYTES ?? 256);

const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
const lambda = new LambdaClient({ region });
const cfn = new CloudFormationClient({ region });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function resolveFunctionNames() {
  const out = await cfn.send(new DescribeStacksCommand({ StackName: STACK_NAME }));
  const outputs = out.Stacks?.[0]?.Outputs ?? [];
  const writer = outputs.find((o) => o.OutputKey === 'WriterFunctionName')?.OutputValue;
  const reader = outputs.find((o) => o.OutputKey === 'ReaderFunctionName')?.OutputValue;
  if (!writer || !reader) {
    throw new Error(
      `Could not resolve writer/reader function names from stack ${STACK_NAME}. ` +
        `Run \`make deploy\` first.`,
    );
  }
  return { writer, reader };
}

async function invokeJson(functionName, payload) {
  const cmd = new InvokeCommand({
    FunctionName: functionName,
    InvocationType: 'RequestResponse',
    Payload: Buffer.from(JSON.stringify(payload)),
    LogType: 'None',
  });
  const result = await lambda.send(cmd);
  if (result.FunctionError) {
    const errBody = result.Payload ? Buffer.from(result.Payload).toString('utf8') : '';
    throw new Error(`Lambda ${functionName} returned error: ${errBody}`);
  }
  if (!result.Payload) {
    throw new Error(`Lambda ${functionName} returned empty payload`);
  }
  return JSON.parse(Buffer.from(result.Payload).toString('utf8'));
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) {
    return 'n/a';
  }
  return `${ms.toLocaleString()}ms`;
}

async function main() {
  const { writer, reader } = await resolveFunctionNames();
  process.stderr.write(`Resolved writer=${writer} reader=${reader}\n`);

  const outDir = resolve(REPO_ROOT, 'out');
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = resolve(outDir, `bench-${stamp}.csv`);
  const csv = createWriteStream(outPath, { encoding: 'utf8' });
  csv.write('run_id,written_at,first_read_at,delay_ms,attempts,succeeded\n');

  const delays = [];
  const outliers = [];
  let succeeded = 0;
  let failed = 0;

  for (let i = 0; i < N; i += 1) {
    const runStart = Date.now();
    const runId = randomUUID();
    const key = `run-${stamp}/${runId}.json`;

    let row;
    try {
      const writeResult = await invokeJson(writer, {
        runId,
        key,
        payloadBytes: PAYLOAD_BYTES,
      });

      const readResult = await invokeJson(reader, {
        runId,
        key: writeResult.key,
        writtenAt: writeResult.writtenAt,
        deadline_ms: DEADLINE_MS,
      });

      row = {
        runId,
        writtenAt: writeResult.writtenAt,
        firstReadAt: readResult.firstReadAt,
        delay_ms: readResult.delay_ms,
        attempts: readResult.attempts,
        succeeded: readResult.succeeded,
      };
    } catch (error) {
      process.stderr.write(`run ${i + 1}/${N} errored: ${error.message}\n`);
      row = {
        runId,
        writtenAt: '',
        firstReadAt: '',
        delay_ms: '',
        attempts: '',
        succeeded: false,
      };
    }

    csv.write(
      [
        row.runId,
        row.writtenAt,
        row.firstReadAt,
        row.delay_ms,
        row.attempts,
        row.succeeded,
      ].join(',') + '\n',
    );

    if (row.succeeded && Number.isFinite(row.delay_ms)) {
      succeeded += 1;
      delays.push(row.delay_ms);
      if (row.delay_ms > 90000) {
        outliers.push({ runId: row.runId, delay_ms: row.delay_ms });
      }
    } else {
      failed += 1;
    }

    const sorted = [...delays].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);

    process.stderr.write(
      `run ${i + 1}/${N} | succeeded=${succeeded} failed=${failed} | ` +
        `p50=${fmtMs(p50)} p95=${fmtMs(p95)} p99=${fmtMs(p99)}\n`,
    );

    const elapsed = Date.now() - runStart;
    const wait = Math.max(0, SPACING_MS - elapsed);
    if (i < N - 1 && wait > 0) {
      await sleep(wait);
    }
  }

  csv.end();

  await new Promise((resolveEnd) => csv.on('close', resolveEnd));

  const sorted = [...delays].sort((a, b) => a - b);
  process.stdout.write('\n=== Benchmark summary ===\n');
  process.stdout.write(`Output:        ${outPath}\n`);
  process.stdout.write(`Runs:          ${N}\n`);
  process.stdout.write(`Succeeded:     ${succeeded}\n`);
  process.stdout.write(`Failed:        ${failed}\n`);
  process.stdout.write(`p50 delay:     ${fmtMs(percentile(sorted, 50))}\n`);
  process.stdout.write(`p95 delay:     ${fmtMs(percentile(sorted, 95))}\n`);
  process.stdout.write(`p99 delay:     ${fmtMs(percentile(sorted, 99))}\n`);
  process.stdout.write(
    `min/max:       ${fmtMs(sorted[0])} / ${fmtMs(sorted.at(-1))}\n`,
  );
  process.stdout.write(`Outliers > 90s: ${outliers.length}\n`);
  for (const o of outliers) {
    process.stdout.write(`  ${o.runId}  ${fmtMs(o.delay_ms)}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`Fatal: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
