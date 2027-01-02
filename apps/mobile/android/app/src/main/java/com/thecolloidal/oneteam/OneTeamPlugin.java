package com.thecolloidal.oneteam;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The web app's bridge to the phone (window.Capacitor.Plugins.OneTeam, see apps/web/lib/native.ts):
 * info, call (direct dialing with CALL_PHONE, else the dialer), requestCallLog, pickRecordingsFolder (Storage Access
 * Framework: the person picks one folder, no storage permission), configure (device key + what the person allowed,
 * from core's answer) and syncNow. Call log and recordings exist only in the "team" build (BuildConfig.CALL_TRACKING).
 */
@CapacitorPlugin(name = "OneTeam", permissions = {
    @Permission(alias = "callPhone", strings = { Manifest.permission.CALL_PHONE }),
    @Permission(alias = "callLog", strings = { Manifest.permission.READ_CALL_LOG, Manifest.permission.READ_PHONE_STATE })
})
public class OneTeamPlugin extends Plugin {
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private SyncStore store() { return new SyncStore(getContext()); }

    @PluginMethod
    public void info(PluginCall call) {
        SyncStore s = store();
        JSObject r = new JSObject();
        r.put("deviceId", s.deviceId());
        r.put("versionName", BuildConfig.VERSION_NAME);
        r.put("versionCode", BuildConfig.VERSION_CODE);
        r.put("flavor", BuildConfig.FLAVOR);
        r.put("model", (Build.MANUFACTURER + " " + Build.MODEL).trim());
        r.put("callPhoneAllowed", getPermissionState("callPhone") == PermissionState.GRANTED);
        r.put("callLogAllowed", BuildConfig.CALL_TRACKING && getPermissionState("callLog") == PermissionState.GRANTED);
        r.put("folderPicked", s.folderUri() != null);
        r.put("folderName", s.folderName());
        r.put("wifiOnly", s.wifiOnly());
        r.put("lastSyncAt", s.lastSyncAt() == 0 ? null : s.lastSyncAt());
        // push needs the Firebase config baked in at build time (google-services.json → string google_app_id)
        r.put("pushReady", getContext().getResources().getIdentifier("google_app_id", "string", getContext().getPackageName()) != 0);
        call.resolve(r);
    }

    // ------------------------------------------------------------------ calling
    @PluginMethod
    public void call(PluginCall call) {
        String phone = call.getString("phone", "");
        if (phone == null || !phone.replaceAll("[\\s()-]", "").matches("\\+?\\d{6,15}")) { call.reject("Phone number looks wrong"); return; }
        if (getPermissionState("callPhone") == PermissionState.GRANTED) { dial(call, true); return; }
        requestPermissionForAlias("callPhone", call, "callPermission");
    }
    @PermissionCallback
    private void callPermission(PluginCall call) { dial(call, getPermissionState("callPhone") == PermissionState.GRANTED); }

    private void dial(PluginCall call, boolean direct) {
        Uri tel = Uri.parse("tel:" + call.getString("phone", "").replaceAll("[\\s()-]", ""));
        try {
            getActivity().startActivity(new Intent(direct ? Intent.ACTION_CALL : Intent.ACTION_DIAL, tel).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (SecurityException | ActivityNotFoundException e) {
            getActivity().startActivity(new Intent(Intent.ACTION_DIAL, tel).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            direct = false;
        }
        JSObject r = new JSObject(); r.put("dialed", direct ? "direct" : "dialer"); call.resolve(r);
    }

    // ------------------------------------------------------------------ call log permission (after the consent screen)
    @PluginMethod
    public void requestCallLog(PluginCall call) {
        if (!BuildConfig.CALL_TRACKING) { JSObject r = new JSObject(); r.put("granted", false); call.resolve(r); return; }
        if (getPermissionState("callLog") == PermissionState.GRANTED) { callLogPermission(call); return; }
        requestPermissionForAlias("callLog", call, "callLogPermission");
    }
    @PermissionCallback
    private void callLogPermission(PluginCall call) {
        JSObject r = new JSObject(); r.put("granted", getPermissionState("callLog") == PermissionState.GRANTED); call.resolve(r);
    }

    // ------------------------------------------------------------------ the recordings folder (Storage Access Framework)
    @PluginMethod
    public void pickRecordingsFolder(PluginCall call) {
        if (!BuildConfig.CALL_TRACKING) { JSObject r = new JSObject(); r.put("picked", false); call.resolve(r); return; }
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        // open the picker where this phone maker's recorder usually saves (the person still chooses)
        List<String> guess = RecordingFolders.suggest(Build.MANUFACTURER);
        if (!guess.isEmpty()) i.putExtra(DocumentsContract.EXTRA_INITIAL_URI, DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:" + guess.get(0)));
        startActivityForResult(call, i, "folderPicked");
    }
    @ActivityCallback
    private void folderPicked(PluginCall call, ActivityResult result) {
        JSObject r = new JSObject();
        Uri uri = result.getData() != null ? result.getData().getData() : null;
        if (result.getResultCode() != android.app.Activity.RESULT_OK || uri == null) { r.put("picked", false); r.put("name", store().folderName()); call.resolve(r); return; }
        getContext().getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        String doc = DocumentsContract.getTreeDocumentId(uri);
        String name = doc.contains(":") ? doc.substring(doc.indexOf(':') + 1) : doc;
        store().folder(uri.toString(), name.isEmpty() ? "/" : name);
        r.put("picked", true); r.put("name", name); call.resolve(r);
    }

    // ------------------------------------------------------------------ sync settings from core's answer, and a round now
    @PluginMethod
    public void configure(PluginCall call) {
        String base = call.getString("apiBase", "");
        if (base != null && !base.isEmpty() && !base.startsWith("https://") && !BuildConfig.DEBUG) { call.reject("https only"); return; }
        boolean callLog = BuildConfig.CALL_TRACKING && Boolean.TRUE.equals(call.getBoolean("callLog", false));
        String key = call.getString("deviceKey");
        store().configure(base == null ? "" : base, key, callLog, callLog && Boolean.TRUE.equals(call.getBoolean("recordings", false)), Boolean.TRUE.equals(call.getBoolean("wifiOnly", true)));
        SyncWorker.schedule(getContext(), callLog && key != null);
        call.resolve();
    }

    @PluginMethod
    public void syncNow(PluginCall call) {
        io.execute(() -> {
            SyncEngine.Result res = SyncEngine.run(getContext());
            JSObject r = new JSObject(); r.put("sent", res.sent); r.put("uploaded", res.uploaded); call.resolve(r);
        });
    }

    // ------------------------------------------------------------------ the APK download (update) opens in the browser
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!BuildConfig.SELF_UPDATE || url == null || !url.startsWith("https://")) { call.reject("Not allowed"); return; }
        getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        call.resolve();
    }
}
