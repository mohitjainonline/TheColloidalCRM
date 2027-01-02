package com.thecolloidal.oneteam;

import android.content.Context;
import android.database.Cursor;
import android.provider.CallLog;
import java.util.ArrayList;
import java.util.List;

/** Reads new entries of the phone's call log (READ_CALL_LOG; the "team" build only). */
final class CallLogReader {
    static final class Entry {
        final long id; final String number; final String type; final long startMs; final long durationSec;
        Entry(long id, String number, String type, long startMs, long durationSec) { this.id = id; this.number = number; this.type = type; this.startMs = startMs; this.durationSec = durationSec; }
    }

    /** in / out / missed / rejected; null = not a call to send (voicemail, blocked, answered elsewhere). */
    static String typeOf(int t) {
        switch (t) {
            case CallLog.Calls.INCOMING_TYPE: return "in";
            case CallLog.Calls.OUTGOING_TYPE: return "out";
            case CallLog.Calls.MISSED_TYPE: return "missed";
            case CallLog.Calls.REJECTED_TYPE: return "rejected";
            default: return null;
        }
    }

    /** Calls with _ID above `afterId` made at or after `sinceMs`, oldest first, at most `limit`. */
    static List<Entry> read(Context c, long afterId, long sinceMs, int limit) {
        List<Entry> out = new ArrayList<>();
        String[] cols = { CallLog.Calls._ID, CallLog.Calls.NUMBER, CallLog.Calls.TYPE, CallLog.Calls.DATE, CallLog.Calls.DURATION };
        try (Cursor cur = c.getContentResolver().query(CallLog.Calls.CONTENT_URI, cols, CallLog.Calls._ID + " > ? AND " + CallLog.Calls.DATE + " >= ?",
                new String[] { String.valueOf(afterId), String.valueOf(sinceMs) }, CallLog.Calls._ID + " ASC")) {
            if (cur == null) return out;
            while (cur.moveToNext() && out.size() < limit) {
                String type = typeOf(cur.getInt(2));
                long id = cur.getLong(0);
                out.add(new Entry(id, cur.getString(1), type, cur.getLong(3), Math.max(0, cur.getLong(4))));
            }
        } catch (SecurityException e) { /* permission taken back: nothing to read */ }
        return out;
    }
}
