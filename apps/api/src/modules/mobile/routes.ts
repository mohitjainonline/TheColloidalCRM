import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError, forbidden, notFound, unauthorized } from '@crm/shared';
import { authenticate, requirePerm } from '../identity/guards.js';
import { customerScope, memberAccess } from '../identity/perms.js';
import { listCustomers } from '../crm/service.js';
import type { CustomersPlace } from '../apps-clients/customers.js';
import type { DrivePhotos } from '../catalog/drive.js';
import { audit } from '../common/helpers.js';

/**
 * N12: the "One Team" Android app (apps/mobile). The app is the live web app in a shell; these routes are what only the
 * phone adds:
 *  - devices: the person's phone registers after sign-in with their consent per feature (call log, recordings, push)
 *    and its Firebase push token; it gets a DEVICE KEY (shown once, stored as a hash) that its background sync uses
 *    (header x-one-device), so no login token sits in the background job. Signing out / "remove phone" revokes it.
 *  - call tracking: off until an admin turns it on for the business (calls.settings). The phone sends new call-log
 *    entries; each is kept once (person + phone + the phone's own call id). Core matches the number to a lead the person
 *    sees (Leads app, op phone_call: the call goes on the lead's timeline) or to a customer they see (core's customer
 *    notes, or only here when customers are in the Customers app); unmatched numbers stay in the "Calls" list, where a
 *    lead can be made from them.
 *  - recordings: the phone's own dialer recorder makes the files; the app uploads the matching file here and core puts it
 *    straight into the business's own Google Drive (folder "One – Call recordings – <business>", drive.file). One keeps
 *    only the Drive file id; the call's timeline gets the Drive link.
 *  - whose calls someone sees: their own always; others by "Kya dikhe" → Phone calls (module `calls`) with calls.read.
 *  - update check: the APK is not from Play, so the app asks for the latest signed version (env MOBILE_APK_*).
 */
export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
export const AUDIO_TYPES = ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/3gpp', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/x-m4a', 'audio/m4a', 'audio/flac'] as const;

export interface LeadsCalls {
  /** Puts calls on the timeline of the leads the person sees with those numbers (null = no such lead / no Leads app). */
  log(tenantId: string, userId: string, calls: { ref: string; phone: string; direction: string; at: string; durationSec: number; leadId?: string }[]): Promise<{ ref: string; leadId: string | null; leadName: string | null; activityId: string | null }[]>;
  recording(tenantId: string, userId: string, r: { leadId: string; activityId: string; url: string }): Promise<void>;
  create(tenantId: string, userId: string, lead: { name: string; phone: string; tags: string[] }): Promise<{ id: string; number?: string; duplicate?: boolean }>;
  available(tenantId: string): Promise<boolean>;
}

export interface MobileApk { version?: string; versionCode?: number; minVersionCode?: number; url?: string; sha256?: string; notes?: string; certSha256?: string }
export const ANDROID_PACKAGE = 'com.thecolloidal.oneteam';

export interface MobileDeps {
  adminPool: Pool;
  data: DataPool;                 // core's customers (a workspace whose customers are still in core)
  customers?: CustomersPlace;     // or the Customers app
  drive: DrivePhotos;
  driveStart: (tenantId: string, userId: string) => Promise<{ url: string }>;
  leads: LeadsCalls;
  pushOn: boolean;
  apk: MobileApk;
}

/** +E.164 from what a phone's call log shows (Indian numbers without a country code get +91). Null: unreadable / private. */
export function normPhone(v: unknown, cc = '91'): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim(); let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  if (d.startsWith('00')) { d = d.slice(2); return d.length >= 8 && d.length <= 15 ? `+${d}` : null; }
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) return `+${cc}${d}`;
  if (d.length === 12 && d.startsWith(cc)) return `+${d}`;
  return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
}

const hashKey = (k: string) => createHash('sha256').update(k).digest('hex');
const mins = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
const DIR_TEXT: Record<string, string> = { in: 'Incoming call', out: 'Outgoing call', missed: 'Missed call', rejected: 'Declined call' };
export const driveLink = (fileId: string) => `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;

interface Settings { enabled: boolean; recordings: boolean; wifiOnly: boolean; unknownCalls: boolean }
interface Device { id: string; tenant_id: string; user_id: string; device_id: string; consent: { callLog?: boolean; recordings?: boolean; push?: boolean } }

const deviceIdRe = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const consentSchema = z.object({ callLog: z.boolean(), recordings: z.boolean(), push: z.boolean(), lang: z.enum(['en', 'hi']).default('en') }).strict();
const callSchema = z.object({
  callId: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/),
  number: z.string().max(40).nullable(),
  type: z.enum(['in', 'out', 'missed', 'rejected']),
  at: z.coerce.date().refine((d) => d.getTime() > Date.UTC(2015, 0, 1) && d.getTime() < Date.now() + 86_400_000, 'bad time'),
  durationSec: z.number().int().min(0).max(86_400)
}).strict();

export async function mobileRoutes(app: FastifyInstance, d: MobileDeps): Promise<void> {
  const db = d.adminPool;

  async function settings(tid: string): Promise<Settings> {
    const r = (await db.query<{ enabled: boolean; recordings: boolean; wifi_only: boolean; unknown_calls: boolean }>('SELECT enabled, recordings, wifi_only, unknown_calls FROM call_settings WHERE tenant_id=$1', [tid])).rows[0];
    return { enabled: r?.enabled ?? false, recordings: r?.recordings ?? false, wifiOnly: r?.wifi_only ?? true, unknownCalls: r?.unknown_calls ?? true };
  }

  /** The phone's background calls: the device key → the device, its person (still active in that business). */
  async function device(req: FastifyRequest): Promise<Device> {
    const key = req.headers['x-one-device'];
    if (typeof key !== 'string' || !/^odk_[A-Za-z0-9_-]{40,60}$/.test(key)) throw unauthorized();
    const dv = (await db.query<Device>(`SELECT id, tenant_id, user_id, device_id, consent FROM mobile_devices WHERE key_hash=$1 AND revoked_at IS NULL`, [hashKey(key)])).rows[0];
    if (!dv) throw unauthorized();
    if (!(await memberAccess(db, dv.tenant_id, dv.user_id))) throw new AppError(403, 'user_inactive', 'This person is not active in this business any more.');
    await db.query('UPDATE mobile_devices SET last_seen_at=now() WHERE id=$1', [dv.id]);
    return dv;
  }

  /** Whose calls this person sees: null = everyone; else user ids (always themselves). */
  async function whoseCalls(tid: string, uid: string): Promise<string[] | null> {
    const a = await memberAccess(db, tid, uid);
    if (!a) throw forbidden();
    if (!a.perms.includes('*') && !a.perms.includes('calls.read')) return [uid];
    const v = await customerScope(db, tid, uid, 'calls');
    return v === undefined ? null : [...new Set([...v, uid])];
  }

  // -------------------------------------------------------------- update check (public: the app asks before sign-in too)
  app.get('/v1/mobile/update', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const q = z.object({ versionCode: z.coerce.number().int().min(0).max(1e9).default(0), flavor: z.enum(['team', 'play']).default('team') }).parse(req.query);
    const a = d.apk;
    // Play builds are updated by the Play Store only (its policy): no download offered
    if (q.flavor === 'play' || !a.versionCode || !a.url) return { available: false, latest: null, mandatory: false };
    return { available: a.versionCode > q.versionCode, mandatory: !!a.minVersionCode && q.versionCode < a.minVersionCode,
      latest: { version: a.version ?? String(a.versionCode), versionCode: a.versionCode, url: a.url, sha256: a.sha256 ?? null, notes: a.notes ?? null } };
  });

  // Android App Links: https://<site>/app/... opens in the One Team app (the web app's host forwards this address here)
  app.get('/.well-known/assetlinks.json', async (_req, reply) => reply.header('cache-control', 'public, max-age=3600').send(
    d.apk.certSha256 ? [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: ANDROID_PACKAGE,
      sha256_cert_fingerprints: d.apk.certSha256.split(',').map((x) => x.trim().toUpperCase()) } }] : []));

  // -------------------------------------------------------------- what the app / settings screen needs to know
  app.get('/v1/mobile/config', { preHandler: authenticate }, async (req) => {
    const s = await settings(req.user.tid);
    const dv = (await db.query(`SELECT device_id AS "deviceId", platform, flavor, app_version AS "appVersion", model, consent, fcm_token IS NOT NULL AS push, last_seen_at AS "lastSeenAt", last_sync_at AS "lastSyncAt"
      FROM mobile_devices WHERE tenant_id=$1 AND user_id=$2 AND revoked_at IS NULL ORDER BY last_seen_at DESC`, [req.user.tid, req.user.sub])).rows;
    const drive = await d.drive.status(req.user.tid);
    return { calls: s, pushAvailable: d.pushOn, drive: { available: drive.available, connected: drive.connected }, devices: dv };
  });

  app.put('/v1/mobile/settings', { preHandler: requirePerm('calls.settings') }, async (req) => {
    const b = z.object({ enabled: z.boolean(), recordings: z.boolean(), wifiOnly: z.boolean(), unknownCalls: z.boolean() }).strict().parse(req.body);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO call_settings (tenant_id, enabled, recordings, wifi_only, unknown_calls, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
        ON CONFLICT (tenant_id) DO UPDATE SET enabled=$2, recordings=$3, wifi_only=$4, unknown_calls=$5, updated_by=$6, updated_at=now()`,
        [req.user.tid, b.enabled, b.enabled && b.recordings, b.wifiOnly, b.unknownCalls, req.user.sub]);
      await audit(c, req.user.tid, req.user.sub, 'calls.settings', 'call_settings', null, b);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    return settings(req.user.tid);
  });

  // the same Google Drive connection as product photos (drive.file): connect it from the phone-app settings too
  app.post('/v1/mobile/drive/google', { preHandler: requirePerm('calls.settings') }, async (req) => d.driveStart(req.user.tid, req.user.sub));

  // the people's phones (admin view): who has the app, what they allowed, last sync
  app.get('/v1/mobile/devices', { preHandler: requirePerm('calls.settings') }, async (req) => ({
    data: (await db.query(`SELECT d.device_id AS "deviceId", d.user_id AS "userId", u.full_name AS "userName", d.platform, d.flavor, d.app_version AS "appVersion", d.model, d.consent,
        d.fcm_token IS NOT NULL AS push, d.last_seen_at AS "lastSeenAt", d.last_sync_at AS "lastSyncAt"
       FROM mobile_devices d JOIN users u ON u.id=d.user_id WHERE d.tenant_id=$1 AND d.revoked_at IS NULL ORDER BY d.last_seen_at DESC LIMIT 500`, [req.user.tid])).rows
  }));

  // -------------------------------------------------------------- devices
  app.post('/v1/mobile/devices', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = z.object({ deviceId: deviceIdRe, platform: z.enum(['android', 'ios']), flavor: z.enum(['team', 'play']).default('team'),
      appVersion: z.string().max(40).optional(), model: z.string().max(80).optional(), fcmToken: z.string().min(20).max(4096).nullable().optional(), consent: consentSchema }).strict().parse(req.body);
    if (req.user.api) throw forbidden();
    // the Play build has no call log / recordings (Play policy): its consent for them is always off
    const consent = { ...b.consent, ...(b.flavor === 'play' ? { callLog: false, recordings: false } : {}), at: new Date().toISOString() };
    const key = `odk_${randomBytes(36).toString('base64url')}`;
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      // a push token belongs to one phone app install: taken from any earlier registration (another person signed in there before)
      if (b.fcmToken) await c.query('UPDATE mobile_devices SET fcm_token=NULL WHERE fcm_token=$1', [b.fcmToken]);
      const id = (await c.query<{ id: string }>(`INSERT INTO mobile_devices (id, tenant_id, user_id, device_id, platform, flavor, app_version, model, key_hash, fcm_token, consent)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          ON CONFLICT (tenant_id, user_id, device_id) DO UPDATE SET platform=$5, flavor=$6, app_version=$7, model=$8, key_hash=$9, fcm_token=$10, consent=$11, revoked_at=NULL, last_seen_at=now()
          RETURNING id`, [randomUUID(), req.user.tid, req.user.sub, b.deviceId, b.platform, b.flavor, b.appVersion ?? null, b.model ?? null, hashKey(key), b.fcmToken ?? null, JSON.stringify(consent)])).rows[0]!.id;
      await audit(c, req.user.tid, req.user.sub, 'mobile.device_register', 'mobile_device', id, { deviceId: b.deviceId, flavor: b.flavor, consent });
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    const s = await settings(req.user.tid);
    return reply.status(201).send({ deviceKey: key, calls: { ...s, callLog: s.enabled && consent.callLog, recordings: s.enabled && s.recordings && consent.recordings }, pushAvailable: d.pushOn });
  });

  // the phone itself (background): a new push token, a changed consent ("turn off any time"), a sign-out
  app.patch('/v1/mobile/device', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const dv = await device(req);
    const b = z.object({ fcmToken: z.string().min(20).max(4096).nullable().optional(), consent: consentSchema.optional(), appVersion: z.string().max(40).optional() }).strict().parse(req.body);
    if (b.fcmToken) await db.query('UPDATE mobile_devices SET fcm_token=NULL WHERE fcm_token=$1 AND id<>$2', [b.fcmToken, dv.id]);
    const flavor = (await db.query<{ flavor: string }>('SELECT flavor FROM mobile_devices WHERE id=$1', [dv.id])).rows[0]!.flavor;
    const consent = b.consent ? { ...b.consent, ...(flavor === 'play' ? { callLog: false, recordings: false } : {}), at: new Date().toISOString() } : null;
    await db.query(`UPDATE mobile_devices SET fcm_token = CASE WHEN $2::boolean THEN $3 ELSE fcm_token END, consent = coalesce($4::jsonb, consent), app_version = coalesce($5, app_version) WHERE id=$1`,
      [dv.id, b.fcmToken !== undefined, b.fcmToken ?? null, consent ? JSON.stringify(consent) : null, b.appVersion ?? null]);
    if (consent) { const c = await db.connect(); try { await audit(c, dv.tenant_id, dv.user_id, 'mobile.consent', 'mobile_device', dv.id, consent); } finally { c.release(); } }
    const s = await settings(dv.tenant_id); const now = consent ?? dv.consent;
    return { calls: { ...s, callLog: s.enabled && !!now.callLog, recordings: s.enabled && s.recordings && !!now.recordings } };
  });
  app.delete('/v1/mobile/device', async (req) => {
    const dv = await device(req);
    await db.query('UPDATE mobile_devices SET revoked_at=now(), fcm_token=NULL WHERE id=$1', [dv.id]);
    const c = await db.connect(); try { await audit(c, dv.tenant_id, dv.user_id, 'mobile.device_remove', 'mobile_device', dv.id); } finally { c.release(); }
    return { removed: true };
  });
  // from the web (Settings → Phone app): remove one of MY phones
  app.delete('/v1/mobile/devices/:deviceId', { preHandler: authenticate }, async (req) => {
    const { deviceId } = z.object({ deviceId: deviceIdRe }).parse(req.params);
    const r = await db.query<{ id: string }>('UPDATE mobile_devices SET revoked_at=now(), fcm_token=NULL WHERE tenant_id=$1 AND user_id=$2 AND device_id=$3 AND revoked_at IS NULL RETURNING id', [req.user.tid, req.user.sub, deviceId]);
    if (!r.rowCount) throw notFound('Phone not found');
    const c = await db.connect(); try { await audit(c, req.user.tid, req.user.sub, 'mobile.device_remove', 'mobile_device', r.rows[0]!.id); } finally { c.release(); }
    return { removed: true };
  });

  // -------------------------------------------------------------- matching a number
  async function findCustomer(tid: string, uid: string, phone: string): Promise<{ id: string; name: string; inCore: boolean } | null> {
    const a = await memberAccess(db, tid, uid);
    if (!a || (!a.perms.includes('*') && !a.perms.includes('customer.read'))) return null;
    type C = { id: string; business_name: string };
    try {
      if (d.customers && (await d.customers.inApp(tid))) {
        const r = (await d.customers.op<{ data: C[] }>(tid, 'list', { whatsapp: phone, limit: 1 }, uid)).data[0];
        return r ? { id: r.id, name: r.business_name, inCore: false } : null;
      }
      const scope = await customerScope(db, tid, uid);
      const r = (await withTenant(d.data, tid, (c) => listCustomers(c, { whatsapp: phone, limit: 1, offset: 0, ...(scope ? { assignedTo: scope } : {}) })))[0] as C | undefined;
      return r ? { id: r.id, name: r.business_name, inCore: true } : null;
    } catch { return null; }   // customers unreachable right now: the call stays unmatched (visible in Calls)
  }

  // -------------------------------------------------------------- call log sync (the phone, background)
  app.post('/v1/mobile/calls/sync', { bodyLimit: 262_144, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const dv = await device(req);
    const b = z.object({ calls: z.array(callSchema).max(200) }).strict().parse(req.body);
    const s = await settings(dv.tenant_id);
    if (!s.enabled) throw new AppError(409, 'calls_off', 'Call tracking is off for this business. An admin can turn it on in Settings → Phone app.');
    if (!dv.consent.callLog) throw new AppError(409, 'consent_off', 'Call log sharing is off on this phone.');
    const tid = dv.tenant_id, uid = dv.user_id;
    const fresh: { id: string; callId: string; phone: string | null; type: string; at: Date; durationSec: number }[] = [];
    const results: { callId: string; id: string; match: string; leadId: string | null; customerId: string | null; wantsRecording: boolean; duplicate: boolean }[] = [];
    const wants = (dur: number, has: boolean) => s.recordings && !!dv.consent.recordings && dur > 0 && !has;
    for (const x of b.calls) {
      const phone = normPhone(x.number);
      const id = randomUUID();
      const ins = await db.query<{ id: string }>(`INSERT INTO calls (id, tenant_id, user_id, device_id, device_call_id, phone, raw_number, direction, started_at, duration_sec, match)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (tenant_id, user_id, device_id, device_call_id) DO NOTHING RETURNING id`,
        [id, tid, uid, dv.device_id, x.callId, phone, x.number?.slice(0, 40) ?? null, x.type, x.at, x.durationSec, phone ? 'unknown' : 'private']);
      if (ins.rowCount) { fresh.push({ id, callId: x.callId, phone, type: x.type, at: x.at, durationSec: x.durationSec }); continue; }
      const old = (await db.query<{ id: string; match: string; lead_id: string | null; customer_id: string | null; recording_file_id: string | null; duration_sec: number }>(
        'SELECT id, match, lead_id, customer_id, recording_file_id, duration_sec FROM calls WHERE tenant_id=$1 AND user_id=$2 AND device_id=$3 AND device_call_id=$4', [tid, uid, dv.device_id, x.callId])).rows[0]!;
      results.push({ callId: x.callId, id: old.id, match: old.match, leadId: old.lead_id, customerId: old.customer_id, wantsRecording: wants(old.duration_sec, !!old.recording_file_id), duplicate: true });
    }
    // leads first (one call to the Leads app for all new calls with a number), then customers
    const withPhone = fresh.filter((f) => f.phone);
    const leadHits = new Map<string, { leadId: string; leadName: string | null; activityId: string | null }>();
    if (withPhone.length && (await d.leads.available(tid).catch(() => false))) {
      try {
        for (const r of await d.leads.log(tid, uid, withPhone.map((f) => ({ ref: f.id, phone: f.phone!, direction: f.type, at: f.at.toISOString(), durationSec: f.durationSec }))))
          if (r.leadId) leadHits.set(r.ref, { leadId: r.leadId, leadName: r.leadName, activityId: r.activityId });
      } catch (e) { req.log.warn({ code: (e as AppError).code }, 'calls: leads app did not take the calls'); }
    }
    const custCache = new Map<string, Awaited<ReturnType<typeof findCustomer>>>();
    for (const f of fresh) {
      const lead = leadHits.get(f.id);
      let match = f.phone ? 'unknown' : 'private'; let customer: Awaited<ReturnType<typeof findCustomer>> = null; let noteId: string | null = null;
      if (lead) match = 'lead';
      else if (f.phone) {
        if (!custCache.has(f.phone)) custCache.set(f.phone, await findCustomer(tid, uid, f.phone));
        customer = custCache.get(f.phone)!;
        if (customer) {
          match = 'customer';
          if (customer.inCore) {
            noteId = randomUUID();
            const body = `📞 ${DIR_TEXT[f.type]}${f.durationSec ? `, ${mins(f.durationSec)}` : ''} (phone)`;
            await withTenant(d.data, tid, (c) => c.query(`INSERT INTO customer_notes (id, tenant_id, customer_id, type, body, created_by, created_at) VALUES ($1,$2,$3,'call',$4,$5,$6)`,
              [noteId, tid, customer!.id, body, uid, f.at])).catch(() => { noteId = null; });
          }
        }
      }
      if (match === 'unknown' && !s.unknownCalls) { await db.query('DELETE FROM calls WHERE id=$1', [f.id]); continue; }
      await db.query(`UPDATE calls SET match=$2, lead_id=$3, lead_name=$4, lead_activity_id=$5, customer_id=$6, customer_name=$7, customer_note_id=$8 WHERE id=$1`,
        [f.id, match, lead?.leadId ?? null, lead?.leadName ?? null, lead?.activityId ?? null, customer?.id ?? null, customer?.name ?? null, noteId]);
      results.push({ callId: f.callId, id: f.id, match, leadId: lead?.leadId ?? null, customerId: customer?.id ?? null, wantsRecording: wants(f.durationSec, false), duplicate: false });
    }
    await db.query('UPDATE mobile_devices SET last_sync_at=now() WHERE id=$1', [dv.id]);
    return { accepted: fresh.length, duplicates: b.calls.length - fresh.length, results };
  });

  // -------------------------------------------------------------- a recording (the phone, background; the file goes to Drive)
  await app.register(async (scope) => {
    for (const mime of [...AUDIO_TYPES, 'application/octet-stream']) scope.addContentTypeParser(mime, { parseAs: 'buffer', bodyLimit: MAX_RECORDING_BYTES + 1024 }, (_req, body, done) => done(null, body));
    scope.post('/v1/mobile/calls/:id/recording', { bodyLimit: MAX_RECORDING_BYTES + 1024, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      const dv = await device(req);
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 256) throw new AppError(400, 'recording_empty', 'The recording file is empty.');
      if (body.length > MAX_RECORDING_BYTES) throw new AppError(413, 'recording_too_big', 'Recordings up to 25 MB are uploaded.');
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      const mime = ct === 'application/octet-stream' ? sniffAudio(body) : (AUDIO_TYPES as readonly string[]).includes(ct) ? ct : null;
      if (!mime) throw new AppError(415, 'recording_type', 'Only audio files (mp3, m4a, aac, amr, ogg, wav…) are uploaded.');
      const s = await settings(dv.tenant_id);
      if (!s.enabled || !s.recordings) throw new AppError(409, 'recordings_off', 'Recording upload is off for this business.');
      if (!dv.consent.recordings) throw new AppError(409, 'consent_off', 'Recording upload is off on this phone.');
      const call = (await db.query<{ id: string; phone: string | null; started_at: Date; direction: string; lead_id: string | null; lead_activity_id: string | null; customer_note_id: string | null; recording_file_id: string | null }>(
        'SELECT id, phone, started_at, direction, lead_id, lead_activity_id, customer_note_id, recording_file_id FROM calls WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND device_id=$4',
        [id, dv.tenant_id, dv.user_id, dv.device_id])).rows[0];
      if (!call) throw notFound('Call not found');
      if (call.recording_file_id) return reply.status(200).send({ fileId: call.recording_file_id, url: driveLink(call.recording_file_id), duplicate: true });
      const biz = (await db.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [dv.tenant_id])).rows[0]?.name;
      let fileId: string;
      try {
        const folder = await d.drive.folder(dv.tenant_id, 'call_recordings', `One – Call recordings${biz ? ` – ${biz}` : ''}`);
        const ext = ({ 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/flac': 'flac' } as Record<string, string>)[mime] ?? 'audio';
        const when = call.started_at.toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');
        const name = `${when} ${DIR_TEXT[call.direction] ?? 'Call'} ${call.phone ?? 'private'}.${ext}`;
        fileId = await d.drive.upload(dv.tenant_id, body, mime, name, folder);
      } catch (e) {
        if (e instanceof AppError && e.code === 'drive_not_connected') throw new AppError(422, 'drive_not_connected', 'The business has not connected Google Drive yet (Settings → Phone app → Connect Google Drive). Recordings are kept in your own Drive.');
        throw e;
      }
      const url = driveLink(fileId);
      await db.query('UPDATE calls SET recording_file_id=$2, recording_name=$3, recording_mime=$4, recording_bytes=$5, recording_at=now() WHERE id=$1',
        [id, fileId, String(req.headers['x-file-name'] ?? '').slice(0, 200) || null, mime, body.length]);
      if (call.lead_id && call.lead_activity_id) await d.leads.recording(dv.tenant_id, dv.user_id, { leadId: call.lead_id, activityId: call.lead_activity_id, url }).catch((e) => req.log.warn({ code: (e as AppError).code }, 'calls: recording link not added to the lead'));
      if (call.customer_note_id) await withTenant(d.data, dv.tenant_id, (c) => c.query(`UPDATE customer_notes SET body = coalesce(body, '') || $2 WHERE id=$1`, [call.customer_note_id, ` · 🎙️ Recording: ${url}`])).catch(() => {});
      const c = await db.connect(); try { await audit(c, dv.tenant_id, dv.user_id, 'calls.recording_upload', 'call', id, { fileId, bytes: body.length, mime }); } finally { c.release(); }
      return reply.status(201).send({ fileId, url });
    });
  });

  // -------------------------------------------------------------- the web: the Calls list, a recording, a lead from a number
  app.get('/v1/calls', { preHandler: authenticate }, async (req) => {
    const q = z.object({ match: z.enum(['lead', 'customer', 'unknown', 'private']).optional(), leadId: z.string().uuid().optional(), customerId: z.string().uuid().optional(),
      userId: z.string().uuid().optional(), before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const who = await whoseCalls(req.user.tid, req.user.sub);
    const rows = (await db.query(`SELECT c.id, c.user_id AS "userId", u.full_name AS "userName", c.phone, c.direction, c.started_at AS "at", c.duration_sec AS "durationSec", c.match,
        c.lead_id AS "leadId", c.lead_name AS "leadName", c.customer_id AS "customerId", c.customer_name AS "customerName", c.recording_file_id IS NOT NULL AS "hasRecording",
        CASE WHEN c.recording_file_id IS NULL THEN NULL ELSE 'https://drive.google.com/file/d/' || c.recording_file_id || '/view' END AS "recordingUrl"
       FROM calls c JOIN users u ON u.id=c.user_id
      WHERE c.tenant_id=$1 AND ($2::uuid[] IS NULL OR c.user_id = ANY($2)) AND ($3::text IS NULL OR c.match=$3) AND ($4::uuid IS NULL OR c.lead_id=$4) AND ($5::uuid IS NULL OR c.customer_id=$5)
        AND ($6::uuid IS NULL OR c.user_id=$6) AND ($7::timestamptz IS NULL OR c.started_at < $7)
      ORDER BY c.started_at DESC LIMIT ${q.limit}`, [req.user.tid, who, q.match ?? null, q.leadId ?? null, q.customerId ?? null, q.userId ?? null, q.before ?? null])).rows;
    return { data: rows, leadsApp: await d.leads.available(req.user.tid).catch(() => false) };
  });

  const visibleCall = async (tid: string, uid: string, id: string) => {
    const who = await whoseCalls(tid, uid);
    const r = (await db.query<{ id: string; user_id: string; phone: string | null; direction: string; started_at: Date; duration_sec: number; match: string; recording_file_id: string | null; recording_mime: string | null; lead_activity_id: string | null }>(
      'SELECT id, user_id, phone, direction, started_at, duration_sec, match, recording_file_id, recording_mime, lead_activity_id FROM calls WHERE id=$1 AND tenant_id=$2 AND ($3::uuid[] IS NULL OR user_id = ANY($3))', [id, tid, who])).rows[0];
    if (!r) throw notFound('Call not found');
    return r;
  };

  // play it in One: the bytes come from the business's Drive each time (One keeps no copy)
  app.get('/v1/calls/:id/recording', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const call = await visibleCall(req.user.tid, req.user.sub, id);
    if (!call.recording_file_id) throw notFound('No recording for this call');
    const bytes = await d.drive.download(req.user.tid, call.recording_file_id);
    if (!bytes) throw new AppError(404, 'recording_gone', 'The recording is no longer in your Google Drive (deleted or moved to trash).');
    return reply.header('content-type', call.recording_mime ?? 'application/octet-stream').header('cache-control', 'private, no-store').send(bytes);
  });

  // an unknown number → a lead (Leads app, with the person's rights); the call goes on its timeline
  app.post('/v1/calls/:id/lead', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(160).optional() }).strict().parse(req.body ?? {});
    const call = await visibleCall(req.user.tid, req.user.sub, id);
    if (call.match !== 'unknown' || !call.phone) throw new AppError(409, 'call_matched', 'This call is already with a lead or customer (or has no number).');
    if (!(await d.leads.available(req.user.tid))) throw new AppError(403, 'app_not_subscribed', 'Add the "Leads" app first (App Store).');
    const lead = await d.leads.create(req.user.tid, req.user.sub, { name: b.name ?? call.phone, phone: call.phone, tags: ['Phone call'] });
    const logged = call.user_id === req.user.sub
      ? (await d.leads.log(req.user.tid, req.user.sub, [{ ref: call.id, phone: call.phone, direction: call.direction, at: call.started_at.toISOString(), durationSec: call.duration_sec, leadId: lead.id }]))[0]
      : null;
    // the same number's other unknown calls (this person's) now belong to that lead too
    await db.query(`UPDATE calls SET match='lead', lead_id=$3, lead_name=$4, lead_activity_id = CASE WHEN id=$5 THEN $6 ELSE lead_activity_id END
      WHERE tenant_id=$1 AND phone=$2 AND match='unknown'`, [req.user.tid, call.phone, lead.id, b.name ?? call.phone, call.id, logged?.activityId ?? null]);
    const c = await db.connect(); try { await audit(c, req.user.tid, req.user.sub, 'calls.lead_create', 'call', call.id, { leadId: lead.id }); } finally { c.release(); }
    return { lead };
  });
}

/** The audio type from the file's first bytes (the phone may not know it). */
export function sniffAudio(b: Buffer): string | null {
  const s = (o: number, n: number) => b.subarray(o, o + n).toString('latin1');
  if (s(0, 3) === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0)) return 'audio/mpeg';
  if (b[0] === 0xff && (b[1]! & 0xf6) === 0xf0) return 'audio/aac';
  if (s(4, 4) === 'ftyp') return s(8, 3) === '3gp' ? 'audio/3gpp' : 'audio/mp4';
  if (s(0, 6) === '#!AMR\n') return 'audio/amr';
  if (s(0, 4) === 'OggS') return 'audio/ogg';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WAVE') return 'audio/wav';
  if (s(0, 4) === 'fLaC') return 'audio/flac';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  return null;
}
