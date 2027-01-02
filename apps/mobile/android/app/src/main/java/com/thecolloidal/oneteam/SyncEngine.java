package com.thecolloidal.oneteam;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.provider.DocumentsContract;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * One sync round (after a call, every ~15 minutes, when the app comes to the front): new call-log entries → core
 * (idempotent: core keeps each phone call id once), then recordings core asked for → matched in the picked folder →
 * uploaded (Wi-Fi only when chosen). Safe to run twice at the same time (synchronized) and after a crash (the last
 * sent id moves only after core answered).
 */
final class SyncEngine {
    static final class Result { int sent; int uploaded; }
    private static final Object LOCK = new Object();
    private static final int MAX_TRIES = 8;
    private static final long GIVE_UP_MS = 3L * 24 * 3600 * 1000;

    static Result run(Context ctx) {
        synchronized (LOCK) { return runLocked(ctx.getApplicationContext()); }
    }

    private static Result runLocked(Context ctx) {
        Result r = new Result();
        SyncStore s = new SyncStore(ctx);
        String key = s.deviceKey();
        if (!BuildConfig.CALL_TRACKING || key == null || s.apiBase().isEmpty() || !s.callLog()) return r;
        if (ctx.checkSelfPermission(Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED) return r;
        ApiClient api = new ApiClient(s.apiBase(), key);
        SimpleDateFormat iso = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        iso.setTimeZone(TimeZone.getTimeZone("UTC"));
        try {
            // 1) the call log, in batches of 100
            for (int round = 0; round < 10; round++) {
                List<CallLogReader.Entry> calls = CallLogReader.read(ctx, s.lastCallId(), s.since(), 100);
                if (calls.isEmpty()) break;
                JSONArray arr = new JSONArray(); long maxId = 0;
                for (CallLogReader.Entry e : calls) {
                    maxId = Math.max(maxId, e.id);
                    if (e.type == null) continue;
                    arr.put(new JSONObject().put("callId", String.valueOf(e.id)).put("number", e.number == null || e.number.isEmpty() ? JSONObject.NULL : e.number)
                        .put("type", e.type).put("at", iso.format(new Date(e.startMs))).put("durationSec", Math.min(86_400, e.durationSec)));
                }
                if (arr.length() > 0) {
                    ApiClient.Response res = api.json("POST", "/v1/mobile/calls/sync", new JSONObject().put("calls", arr).toString());
                    if (res.status == 401) { s.revoked(); return r; }
                    if (res.status == 409 || res.status == 403) return r;      // tracking / consent off, person inactive
                    if (res.status != 200) return r;                           // try again next round
                    JSONArray results = new JSONObject(res.body).getJSONArray("results");
                    for (int i = 0; i < results.length(); i++) {
                        JSONObject x = results.getJSONObject(i);
                        if (!x.optBoolean("wantsRecording")) continue;
                        for (CallLogReader.Entry e : calls) if (String.valueOf(e.id).equals(x.optString("callId"))) s.addPending(x.getString("id"), e.number, e.startMs, e.durationSec);
                    }
                    r.sent += arr.length();
                }
                s.sent(maxId);
                if (calls.size() < 100) break;
            }
            // 2) recordings
            if (s.recordings() && s.folderUri() != null && (!s.wifiOnly() || unmetered(ctx))) r.uploaded = uploadRecordings(ctx, s, api);
        } catch (Exception e) { /* network or a bad answer: the next round tries again */ }
        return r;
    }

    private static boolean unmetered(Context ctx) {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkCapabilities nc = cm == null ? null : cm.getNetworkCapabilities(cm.getActiveNetwork());
        return nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }

    /** The picked folder's files (name, changed time, size), one query; sub-folders one level deep (some recorders use per-date folders). */
    private static List<RecordingMatcher.Candidate> listFolder(Context ctx, Uri tree) {
        List<RecordingMatcher.Candidate> out = new ArrayList<>();
        List<String> dirs = new ArrayList<>(); dirs.add(DocumentsContract.getTreeDocumentId(tree));
        for (int depth = 0; depth < 2 && !dirs.isEmpty(); depth++) {
            List<String> next = new ArrayList<>();
            for (String dir : dirs) {
                Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, dir);
                String[] cols = { DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                    DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_MIME_TYPE };
                try (Cursor c = ctx.getContentResolver().query(children, cols, null, null, null)) {
                    while (c != null && c.moveToNext() && out.size() < 5000) {
                        String id = c.getString(0);
                        if (DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(4))) { if (next.size() < 50) next.add(id); continue; }
                        out.add(new RecordingMatcher.Candidate(c.getString(1), c.getLong(2), c.getLong(3), DocumentsContract.buildDocumentUriUsingTree(tree, id)));
                    }
                } catch (Exception ignored) { /* folder gone or grant removed */ }
            }
            dirs = next;
        }
        return out;
    }

    private static int uploadRecordings(Context ctx, SyncStore s, ApiClient api) throws Exception {
        JSONArray pend = s.pending();
        if (pend.length() == 0) return 0;
        List<RecordingMatcher.Candidate> files = listFolder(ctx, Uri.parse(s.folderUri()));
        JSONArray keep = new JSONArray(); int uploaded = 0; long now = System.currentTimeMillis();
        for (int i = 0; i < pend.length(); i++) {
            JSONObject p = pend.getJSONObject(i);
            if (uploaded >= 5) { keep.put(p); continue; }   // a few per round: small batteries, small data plans
            RecordingMatcher.Candidate f = RecordingMatcher.best(files, p.optString("number"), p.getLong("start"), p.getLong("duration"), TimeZone.getDefault());
            boolean done = false;
            if (f != null) {
                byte[] bytes = readAll(ctx, (Uri) f.ref);
                if (bytes != null) {
                    ApiClient.Response res = api.send("POST", "/v1/mobile/calls/" + p.getString("id") + "/recording", RecordingMatcher.mimeOf(f.name), bytes, f.name);
                    if (res.status == 201 || res.status == 200) { uploaded++; done = true; }
                    else if (res.status == 401) { s.revoked(); return uploaded; }
                    else if (res.status == 404 || res.status == 413 || res.status == 415) done = true;   // nothing more to do for this one
                    else if (res.status == 409) { keep.put(p); continue; }                              // switched off: keep for later
                }
            }
            if (done) continue;
            int tries = p.optInt("tries") + 1;
            // no file yet (the recorder may still be writing) or an error: try again, give up after a while
            if (tries < MAX_TRIES && now - p.getLong("start") < GIVE_UP_MS) { p.put("tries", tries); keep.put(p); }
        }
        s.pending(keep);
        return uploaded;
    }

    private static byte[] readAll(Context ctx, Uri uri) {
        try (InputStream in = ctx.getContentResolver().openInputStream(uri); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) return null;
            byte[] buf = new byte[65536]; int n;
            while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); if (out.size() > RecordingMatcher.MAX_BYTES) return null; }
            return out.toByteArray();
        } catch (Exception e) { return null; }
    }
}
