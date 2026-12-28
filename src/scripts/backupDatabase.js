/**
 * Read-only backup of the whole database, in the same layout as `mongodump --gzip`
 * (so `mongorestore --gzip <folder>` can restore it). Never deletes or overwrites:
 * every run writes a new timestamped folder.
 *
 *   node src/scripts/backupDatabase.js [parentFolder]   (default: ~/veekay-db-backups)
 *
 * Needs at least 1 GB free disk. Old backups are never deleted by this script.
 *
 * The backup holds customer personal data — keep it private and off shared drives.
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const mongoose = require('mongoose');
const { EJSON } = require('mongoose').mongo.BSON;

const MIN_FREE_GB = 1;

(async () => {
  // Stop (without touching anything) if the disk is nearly full, so a backup never fills it up.
  const parent = process.argv[2] || path.join(os.homedir(), 'veekay-db-backups');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const fsStat = fs.statfsSync(parent);
  const freeGb = (fsStat.bavail * fsStat.bsize) / 1073741824;
  if (freeGb < MIN_FREE_GB) throw new Error(`Only ${freeGb.toFixed(1)} GB free on the disk (need ${MIN_FREE_GB} GB). Backup skipped.`);

  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const root = path.join(parent, stamp);
  const dir = path.join(root, db.databaseName);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const collections = (await db.listCollections({ type: 'collection' }).toArray()).filter((c) => !c.name.startsWith('system.'));
  let total = 0;
  for (const info of collections) {
    const coll = db.collection(info.name);
    let count = 0;
    async function* docs() {
      for await (const raw of coll.find({}, { raw: true })) { count += 1; yield raw; }
    }
    const file = path.join(dir, `${info.name}.bson.gz`);
    await pipeline(Readable.from(docs()), zlib.createGzip(), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    const meta = { options: info.options || {}, indexes: await coll.indexes(), collectionName: info.name, type: 'collection' };
    fs.writeFileSync(path.join(dir, `${info.name}.metadata.json.gz`), zlib.gzipSync(EJSON.stringify(meta, { relaxed: false })), { flag: 'wx', mode: 0o600 });

    // Read the file back: every BSON document starts with its own length.
    const buf = zlib.gunzipSync(fs.readFileSync(file));
    let at = 0; let found = 0;
    while (at < buf.length) { at += buf.readInt32LE(at); found += 1; }
    if (found !== count || at !== buf.length) throw new Error(`${info.name}: file check failed (${found} of ${count})`);
    total += count;
    console.log(`${String(count).padStart(8)}  ${info.name}`);
  }
  console.log(`\nDone: ${collections.length} collections, ${total} documents\n${root}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('Backup failed:', e.message); process.exit(1); });
