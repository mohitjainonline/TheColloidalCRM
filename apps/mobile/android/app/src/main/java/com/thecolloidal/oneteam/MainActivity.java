package com.thecolloidal.oneteam;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

/** The WebView with the live web app; registers the One Team plugin (dialing, call log / recordings sync, info). */
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(OneTeamPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // the phone was restarted or the app updated: keep the background sync going when the person allowed it
        SyncStore s = new SyncStore(this);
        SyncWorker.schedule(this, s.callLog() && s.deviceKey() != null);
    }
}
