// Publish a new APK for the in-app auto update.
//
//   node tools/publish-apk.mjs path/to/app.apk --versionCode 59 --versionName 5.9 \
//        --note "3-2-1 countdown and coin toss"
//
// Writes exactly two things, both at fixed paths:
//   update/skyline-spike.apk   the build (replaced, never added to)
//   update/manifest.json       versionCode, versionName, apkMd5, apkSize, note, apkUrl, updatedAt
//
// The server recomputes apkMd5/apkSize from the file it actually serves, so a
// stale manifest can never claim the wrong hash.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UPDATE = path.join(ROOT, 'update');
const APK_OUT = path.join(UPDATE, 'skyline-spike.apk');
const MANIFEST_OUT = path.join(UPDATE, 'manifest.json');
const DEFAULT_BASE = 'https://volley-mp.onrender.com';

const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith('--'));
function flag(name, fallback = null) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
if (!src) {
  console.error('usage: node tools/publish-apk.mjs <app.apk> --versionCode N --versionName X --note "..."');
  process.exit(1);
}

const bytes = fs.readFileSync(src);
fs.mkdirSync(UPDATE, { recursive: true });
fs.writeFileSync(APK_OUT, bytes);

const manifest = {
  versionCode: Number.parseInt(flag('versionCode', '0'), 10) || 0,
  versionName: flag('versionName', '0.0.0'),
  apkMd5: crypto.createHash('md5').update(bytes).digest('hex'),
  apkSize: bytes.length,
  note: flag('note', ''),
  apkUrl: `${flag('base', DEFAULT_BASE)}/update/skyline-spike.apk`,
  updatedAt: new Date().toISOString(),
};
fs.writeFileSync(MANIFEST_OUT, JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
