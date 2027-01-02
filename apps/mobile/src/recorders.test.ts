// The recorder folder list is kept twice (TypeScript for docs/tools, Java for the app): they must agree. Plus the
// Android project's safety rules that are easy to break by accident: call log permissions only in the "team" build,
// no broad storage permission, release signing only from the environment (GitHub secrets).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RECORDER_FOLDERS, suggestFolders } from './recorders.js';

const root = fileURLToPath(new URL('../android/app/', import.meta.url));
const read = (p: string) => readFileSync(root + p, 'utf8');

test('recorder folders: the Java list equals the TypeScript list', () => {
  const java = read('src/main/java/com/thecolloidal/oneteam/RecordingFolders.java');
  const rows = [...java.matchAll(/\{\s*("[^}]*")\s*\}/g)].map((m) => [...m[1]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]!));
  assert.deepEqual(rows, RECORDER_FOLDERS.map((f) => [f.maker, ...f.paths]));
  assert.equal(suggestFolders('samsung')[0], 'Recordings/Call');
  assert.ok(suggestFolders('Redmi').includes('MIUI/sound_recorder/call_rec'));
  assert.ok(suggestFolders('some new maker').length > 10);
});

test('Android project: permissions per build, no storage permission, signing from the environment only', () => {
  const main = read('src/main/AndroidManifest.xml'); const team = read('src/team/AndroidManifest.xml');
  const perms = (x: string) => [...x.matchAll(/<uses-permission android:name="android\.permission\.([A-Z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(perms(main).sort(), ['ACCESS_NETWORK_STATE', 'CALL_PHONE', 'INTERNET', 'POST_NOTIFICATIONS']);
  assert.deepEqual(perms(team).sort(), ['READ_CALL_LOG', 'READ_PHONE_STATE']);
  for (const x of [main, team]) assert.doesNotMatch(x, /STORAGE|MANAGE_EXTERNAL|READ_MEDIA|REQUEST_INSTALL_PACKAGES|WRITE_CALL_LOG|PROCESS_OUTGOING_CALLS|SMS/);
  const gradle = read('build.gradle');
  assert.match(gradle, /play \{[^}]*CALL_TRACKING", "false"[^}]*SELF_UPDATE", "false"/s);
  assert.match(gradle, /team \{[^}]*CALL_TRACKING", "true"/s);
  assert.match(gradle, /System\.getenv\("ONE_KEYSTORE_PASSWORD"\)/);
  assert.doesNotMatch(gradle, /storePassword\s+["']/);
});
