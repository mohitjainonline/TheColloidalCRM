package com.thecolloidal.oneteam;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The app's own small state in private storage (no other app can read it): the device id (random, made once), core's
 * address and the DEVICE KEY core gave this phone (only usable for this phone's sync; revoked on sign-out), what the
 * person allowed, the last call-log id sent, the recordings folder (a persisted Storage Access Framework grant) and
 * the queue of recordings still to upload.
 */
final class SyncStore {
    private final SharedPreferences p;
    SyncStore(Context c) { p = c.getSharedPreferences("one_team_sync", Context.MODE_PRIVATE); }

    String deviceId() {
        String id = p.getString("deviceId", null);
        if (id == null) { id = UUID.randomUUID().toString(); p.edit().putString("deviceId", id).apply(); }
        return id;
    }
    String apiBase() { return p.getString("apiBase", ""); }
    String deviceKey() { return p.getString("deviceKey", null); }
    boolean callLog() { return p.getBoolean("callLog", false); }
    boolean recordings() { return p.getBoolean("recordings", false); }
    boolean wifiOnly() { return p.getBoolean("wifiOnly", true); }
    long lastCallId() { return p.getLong("lastCallId", 0); }
    long since() { return p.getLong("since", 0); }
    long lastSyncAt() { return p.getLong("lastSyncAt", 0); }
    String folderUri() { return p.getString("folderUri", null); }
    String folderName() { return p.getString("folderName", null); }

    void configure(String apiBase, String deviceKey, boolean callLog, boolean recordings, boolean wifiOnly) {
        SharedPreferences.Editor e = p.edit().putString("apiBase", apiBase).putBoolean("callLog", callLog).putBoolean("recordings", recordings).putBoolean("wifiOnly", wifiOnly);
        if (deviceKey == null) e.remove("deviceKey"); else e.putString("deviceKey", deviceKey);
        // calls are sent only from the moment the person allowed it (never the older history)
        if (callLog && p.getLong("since", 0) == 0) e.putLong("since", System.currentTimeMillis());
        if (!callLog) e.putLong("since", 0).putLong("lastCallId", 0).remove("pending");
        e.apply();
    }
    void revoked() { p.edit().remove("deviceKey").putBoolean("callLog", false).putBoolean("recordings", false).remove("pending").apply(); }
    void sent(long lastId) { p.edit().putLong("lastCallId", Math.max(lastId, lastCallId())).putLong("lastSyncAt", System.currentTimeMillis()).apply(); }
    void folder(String uri, String name) { p.edit().putString("folderUri", uri).putString("folderName", name).apply(); }

    /** Recordings to upload: [{ id (core's call id), number, start, duration, tries }]. */
    JSONArray pending() {
        try { return new JSONArray(p.getString("pending", "[]")); } catch (JSONException e) { return new JSONArray(); }
    }
    void pending(JSONArray a) { p.edit().putString("pending", a.toString()).apply(); }
    void addPending(String id, String number, long start, long duration) {
        JSONArray a = pending();
        try {
            for (int i = 0; i < a.length(); i++) if (id.equals(a.getJSONObject(i).optString("id"))) return;
            if (a.length() >= 200) a.remove(0);
            a.put(new JSONObject().put("id", id).put("number", number == null ? "" : number).put("start", start).put("duration", duration).put("tries", 0));
        } catch (JSONException ignored) { return; }
        pending(a);
    }
}
