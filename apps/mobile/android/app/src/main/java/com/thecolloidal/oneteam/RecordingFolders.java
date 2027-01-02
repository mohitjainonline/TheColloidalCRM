package com.thecolloidal.oneteam;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;

/**
 * Where phone makers' own call recorders save files (relative to shared storage). Used only to open the system folder
 * picker at the right place; the person confirms the folder. Same list as apps/mobile/src/recorders.ts (a test checks).
 */
public final class RecordingFolders {
    private RecordingFolders() {}

    static final String[][] FOLDERS = {
        { "samsung", "Recordings/Call", "Call", "Sounds/Call recordings" },
        { "xiaomi", "MIUI/sound_recorder/call_rec", "Recordings/Call recordings", "Music/Recordings/Call Recordings" },
        { "oppo", "Music/Recordings/Call Recordings", "Recordings/Call Recordings", "Record/PhoneRecord" },
        { "realme", "Music/Recordings/Call Recordings", "Recordings/Call Recordings", "Record/PhoneRecord" },
        { "oneplus", "Music/Recordings/Call Recordings", "Record/PhoneRecord", "Recordings/Call Recordings" },
        { "vivo", "Record/Call", "Recordings/Call", "Music/Record/Call" },
        { "huawei", "Sounds/CallRecord", "Record" },
        { "tecno", "Recordings/Call", "Record/Call" },
        { "google" }   // Google Phone keeps recordings in its own app storage: not readable by other apps
    };

    /** Folders to suggest for Build.MANUFACTURER (unknown maker: all of them). */
    public static List<String> suggest(String manufacturer) {
        String m = manufacturer == null ? "" : manufacturer.toLowerCase(Locale.ROOT);
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (String[] f : FOLDERS) {
            String maker = f[0];
            boolean hit = m.contains(maker) || (maker.equals("huawei") && m.contains("honor"))
                || (maker.equals("tecno") && (m.contains("infinix") || m.contains("itel"))) || (maker.equals("xiaomi") && (m.contains("redmi") || m.contains("poco")));
            if (hit) for (int i = 1; i < f.length; i++) out.add(f[i]);
        }
        if (out.isEmpty()) for (String[] f : FOLDERS) for (int i = 1; i < f.length; i++) out.add(f[i]);
        return new ArrayList<>(out);
    }
}
