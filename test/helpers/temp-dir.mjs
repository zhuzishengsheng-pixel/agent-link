import fs from 'node:fs';

export function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'ENOTEMPTY' || err.code === 'EBUSY')) {
      console.warn(`[teardown] keeping temp dir, cleanup failed after bounded retries: ${dir} (${err.code})`);
      return false;
    }
    throw err;
  }
}
