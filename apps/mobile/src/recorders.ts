/**
 * N12: where the phone's OWN call recorder saves its files (relative to the shared storage root, /storage/emulated/0).
 * Android 10+ does not let apps record calls, so One Team uses the files the dialer already makes. The person picks the
 * folder once through the system folder picker (Storage Access Framework: no broad storage permission); the app opens
 * the picker at the folder suggested here for their phone's maker. The same list is in the Android code
 * (RecordingFolders.java) — recorders.test.ts checks they agree.
 *
 * Collected from the makers' help pages and user reports (2024–2026); folder names change with OS updates, so treat as a
 * starting point and verify on real phones (docs/mobile-app.md → "Recording folders").
 */
export interface RecorderFolder { maker: string; os: string; paths: string[]; note?: string }

export const RECORDER_FOLDERS: RecorderFolder[] = [
  { maker: 'samsung', os: 'One UI 4+ (Samsung Phone app)', paths: ['Recordings/Call', 'Call', 'Sounds/Call recordings'] },
  { maker: 'xiaomi', os: 'MIUI / HyperOS (Xiaomi, Redmi, POCO)', paths: ['MIUI/sound_recorder/call_rec', 'Recordings/Call recordings', 'Music/Recordings/Call Recordings'] },
  { maker: 'oppo', os: 'ColorOS (OPPO, Realme UI, OxygenOS 12+)', paths: ['Music/Recordings/Call Recordings', 'Recordings/Call Recordings', 'Record/PhoneRecord'] },
  { maker: 'realme', os: 'Realme UI (ColorOS based)', paths: ['Music/Recordings/Call Recordings', 'Recordings/Call Recordings', 'Record/PhoneRecord'] },
  { maker: 'oneplus', os: 'OxygenOS (OnePlus; older versions used Record/PhoneRecord)', paths: ['Music/Recordings/Call Recordings', 'Record/PhoneRecord', 'Recordings/Call Recordings'] },
  { maker: 'vivo', os: 'Funtouch OS / OriginOS (vivo, iQOO)', paths: ['Record/Call', 'Recordings/Call', 'Music/Record/Call'] },
  { maker: 'huawei', os: 'EMUI (Huawei, Honor)', paths: ['Sounds/CallRecord', 'Record'] },
  { maker: 'tecno', os: 'HiOS / XOS (Tecno, Infinix, itel)', paths: ['Recordings/Call', 'Record/Call'] },
  { maker: 'google', os: 'Google Phone app (Pixel, Motorola, Nokia, many others)', paths: [],
    note: 'Google Phone keeps call recordings inside its own app storage: no other app can read them. On such phones only the call log syncs.' }
];

/** The folders to suggest for a phone maker (Build.MANUFACTURER, any case); unknown makers get every known folder. */
export function suggestFolders(manufacturer: string): string[] {
  const m = manufacturer.trim().toLowerCase();
  const hit = RECORDER_FOLDERS.filter((f) => m.includes(f.maker) || (f.maker === 'huawei' && m.includes('honor')) || (f.maker === 'tecno' && (m.includes('infinix') || m.includes('itel'))) || (f.maker === 'xiaomi' && (m.includes('redmi') || m.includes('poco'))));
  const list = (hit.length ? hit : RECORDER_FOLDERS).flatMap((f) => f.paths);
  return [...new Set(list)];
}
