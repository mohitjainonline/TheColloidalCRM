package com.thecolloidal.oneteam;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.telephony.TelephonyManager;

/**
 * "team" build only: when a call ends (phone state back to IDLE), schedule a sync so the call reaches the CRM within
 * a minute. Needs READ_PHONE_STATE (asked together with the call log, after consent). Reads nothing itself.
 */
public class CallStateReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        if (!TelephonyManager.ACTION_PHONE_STATE_CHANGED.equals(i.getAction())) return;
        if (TelephonyManager.EXTRA_STATE_IDLE.equals(i.getStringExtra(TelephonyManager.EXTRA_STATE)) && new SyncStore(c).callLog()) SyncWorker.afterCall(c);
    }
}
