// Reader Lambda: polls /mnt/s3files/<key> until the file exists AND its
// content's runId/writtenAt match the input. Records firstReadAt and returns
// { runId, writtenAt, firstReadAt, delay_ms, attempts, succeeded }.
//
// Event shape:
//   { runId: string, key: string, writtenAt: number, deadline_ms?: number,
//     poll_interval_ms?: number }

import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MOUNT_PATH = process.env.MOUNT_PATH ?? '/mnt/s3files';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const handler = async (event) => {
  if (
    !event ||
    typeof event.runId !== 'string' ||
    typeof event.key !== 'string' ||
    typeof event.writtenAt !== 'number'
  ) {
    throw new Error(
      'Reader event requires { runId: string, key: string, writtenAt: number }',
    );
  }

  const deadlineMs = Number.isFinite(event.deadline_ms) ? event.deadline_ms : 180000;
  const pollIntervalMs = Number.isFinite(event.poll_interval_ms) ? event.poll_interval_ms : 250;
  const targetPath = join(MOUNT_PATH, event.key);

  const start = Date.now();
  let attempts = 0;
  let firstReadAt = null;
  let lastError = null;

  while (Date.now() - start < deadlineMs) {
    attempts += 1;

    try {
      await access(targetPath);
      const raw = await readFile(targetPath, { encoding: 'utf8' });
      const parsed = JSON.parse(raw);

      if (parsed.runId === event.runId && parsed.writtenAt === event.writtenAt) {
        firstReadAt = Date.now();
        break;
      }

      // File exists but not the one we're waiting for (stale from prior run).
      lastError = `runId/writtenAt mismatch (saw runId=${parsed.runId}, writtenAt=${parsed.writtenAt})`;
    } catch (error) {
      lastError = error?.code ?? error?.message ?? String(error);
    }

    await sleep(pollIntervalMs);
  }

  const succeeded = firstReadAt !== null;

  return {
    runId: event.runId,
    key: event.key,
    writtenAt: event.writtenAt,
    firstReadAt,
    delay_ms: succeeded ? firstReadAt - event.writtenAt : null,
    attempts,
    succeeded,
    lastError: succeeded ? null : lastError,
  };
};
