const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const db = require('../db/schema');
const storage = require('./storage');

// The only copy of the accounts, purchases and payout records is one SQLite
// file on one disk. This takes a consistent snapshot (SQLite's online backup,
// safe while the app is serving requests), compresses it and uploads it to a
// PRIVATE R2 bucket, then deletes snapshots older than KEEP_DAYS.
//
// Off unless R2_BACKUP_BUCKET is set. It must be a different bucket from
// R2_BUCKET_NAME: that one serves covers publicly, and a database snapshot
// (emails, phone numbers, password hashes) must never be reachable from it.
const KEEP_DAYS = 30;
const PREFIX = 'db/';

function backupBucket() {
  const bucket = process.env.R2_BACKUP_BUCKET;
  if (!bucket || bucket === process.env.R2_BUCKET_NAME) return null;
  return bucket;
}

function isEnabled() {
  return storage.isConfigured() && !!backupBucket();
}

function dateOf(key) {
  const m = /zimselar-(\d{4}-\d{2}-\d{2})\.sqlite\.gz$/.exec(key);
  return m ? new Date(`${m[1]}T00:00:00Z`) : null;
}

async function runBackup(now = new Date()) {
  const bucket = backupBucket();
  if (!isEnabled()) throw new Error('Backups are not configured (R2_BACKUP_BUCKET missing or same as the public bucket).');

  const stamp = now.toISOString().slice(0, 10);
  const snapshot = path.join(os.tmpdir(), `scorpio-snapshot-${stamp}-${process.pid}.sqlite`);
  await db.backup(snapshot);
  try {
    const key = `${PREFIX}zimselar-${stamp}.sqlite.gz`;
    await storage.uploadStreamToBucket(bucket, key, fs.createReadStream(snapshot).pipe(zlib.createGzip()), 'application/gzip');

    const cutoff = now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000;
    const stale = (await storage.listKeys(bucket, PREFIX)).filter(k => {
      const d = dateOf(k);
      return d && d.getTime() < cutoff;
    });
    await storage.deleteKeysFromBucket(bucket, stale);
    return { key, pruned: stale.length };
  } finally {
    fs.rmSync(snapshot, { force: true });
  }
}

function startBackups(intervalMs = 24 * 60 * 60 * 1000, firstRunDelayMs = 5 * 60 * 1000) {
  if (!isEnabled()) {
    console.log('[backup] disabled (set R2_BACKUP_BUCKET to a private bucket to enable nightly database backups)');
    return null;
  }
  const run = () => runBackup()
    .then(r => console.log(`[backup] uploaded ${r.key}, pruned ${r.pruned}`))
    .catch(err => console.error('[backup] FAILED:', err.message));
  setTimeout(run, firstRunDelayMs).unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}

module.exports = { runBackup, startBackups, isEnabled };
