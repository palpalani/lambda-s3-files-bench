// Writer Lambda: writes a JSON payload containing { runId, writtenAt, payloadSize }
// to /mnt/s3files/<key>. Returns the writtenAt timestamp so the driver can
// hand it to the Reader Lambda.
//
// Event shape: { runId: string, key: string, payloadBytes?: number }

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MOUNT_PATH = process.env.MOUNT_PATH ?? '/mnt/s3files';
const RUN_PREFIX = process.env.RUN_PREFIX ?? 'bench';

export const handler = async (event) => {
  if (!event || typeof event.runId !== 'string' || typeof event.key !== 'string') {
    throw new Error('Writer event requires { runId: string, key: string }');
  }

  const payloadBytes = Number.isFinite(event.payloadBytes) ? event.payloadBytes : 256;
  const filler = 'x'.repeat(Math.max(0, payloadBytes - 200));

  const fullKey = event.key.startsWith(`${RUN_PREFIX}/`)
    ? event.key
    : `${RUN_PREFIX}/${event.key}`;

  const targetPath = join(MOUNT_PATH, fullKey);

  // Take the timestamp as close to the actual write call as possible.
  const writtenAt = Date.now();
  const payload = {
    runId: event.runId,
    writtenAt,
    payloadSize: payloadBytes,
    filler,
  };

  await writeFile(targetPath, JSON.stringify(payload), { encoding: 'utf8' });

  return {
    runId: event.runId,
    key: fullKey,
    writtenAt,
    payloadSize: payloadBytes,
  };
};
