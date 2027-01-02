package com.thecolloidal.oneteam;

import java.util.Calendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Finds the phone recorder's file for one call (pure Java, unit-tested). Dialer recorders name files with the number or
 * the contact's name and a time stamp (Samsung "Call recording 98765 43210_240102_101530.m4a", MIUI
 * "98765 43210(9876543210)_20240102101530.mp3", ColorOS "9876543210-2401021015.m4a" …) and finish writing when the
 * call ends. A file is a candidate when it is audio, was last changed between the call's start and a few minutes after
 * its end; the best is the one whose name has the number, then the one whose name time or change time is nearest.
 */
public final class RecordingMatcher {
    private RecordingMatcher() {}

    public static final long MAX_BYTES = 25L * 1024 * 1024;
    private static final long SLACK_BEFORE_MS = 60_000;          // clocks / recorder start
    private static final long SLACK_AFTER_MS = 10 * 60_000;      // the recorder writing the file after the call

    public static final class Candidate {
        public final String name; public final long modifiedMs; public final long bytes; public final Object ref;
        public Candidate(String name, long modifiedMs, long bytes, Object ref) { this.name = name; this.modifiedMs = modifiedMs; this.bytes = bytes; this.ref = ref; }
    }

    private static final String[] AUDIO = { ".mp3", ".m4a", ".aac", ".amr", ".3gp", ".3gpp", ".ogg", ".opus", ".wav", ".awb", ".flac" };

    public static boolean isAudio(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        for (String e : AUDIO) if (n.endsWith(e)) return true;
        return false;
    }

    /** The content type to send for a file name (core also checks the bytes). */
    public static String mimeOf(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".m4a")) return "audio/mp4";
        if (n.endsWith(".aac")) return "audio/aac";
        if (n.endsWith(".amr") || n.endsWith(".awb")) return "audio/amr";
        if (n.endsWith(".3gp") || n.endsWith(".3gpp")) return "audio/3gpp";
        if (n.endsWith(".ogg")) return "audio/ogg";
        if (n.endsWith(".opus")) return "audio/opus";
        if (n.endsWith(".wav")) return "audio/wav";
        if (n.endsWith(".flac")) return "audio/flac";
        return "application/octet-stream";
    }

    // 20240102101530 / 20240102_101530 / 2024-01-02 10-15-30 / 240102_101530 / 2401021015
    private static final Pattern STAMP = Pattern.compile("(20\\d{2}|\\d{2})[-_.]?(\\d{2})[-_.]?(\\d{2})[ _T-]?(\\d{2})[-_.:]?(\\d{2})(?:[-_.:]?(\\d{2}))?");

    /**
     * The time written in a file name (phone's local time zone) within two days of `nearMs` (the call), or -1. The
     * window matters: digits of a phone number next to the stamp can read as another valid date.
     */
    public static long timeInName(String name, TimeZone tz, long nearMs) {
        Matcher m = STAMP.matcher(name);
        // every start position (a phone number before the stamp must not swallow part of it)
        for (int from = 0; from < name.length() && m.find(from); from = m.start() + 1) {
            int y = Integer.parseInt(m.group(1)); if (y < 100) y += 2000;
            int mo = Integer.parseInt(m.group(2)), d = Integer.parseInt(m.group(3)), h = Integer.parseInt(m.group(4)), mi = Integer.parseInt(m.group(5));
            int s = m.group(6) != null ? Integer.parseInt(m.group(6)) : 0;
            if (y < 2015 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) continue;
            Calendar c = Calendar.getInstance(tz); c.clear(); c.set(y, mo - 1, d, h, mi, s);
            long t = c.getTimeInMillis();
            if (Math.abs(t - nearMs) <= 2L * 24 * 3600 * 1000) return t;
        }
        return -1;
    }

    /** The best file for a call, or null. startMs = the call log's DATE, durationSec = its DURATION. */
    public static Candidate best(List<Candidate> files, String number, long startMs, long durationSec, TimeZone tz) {
        long end = startMs + durationSec * 1000;
        String digits = PhoneNumbers.last10(number);
        Candidate best = null; long bestScore = Long.MAX_VALUE;
        for (Candidate f : files) {
            if (f == null || f.name == null || !isAudio(f.name) || f.bytes <= 0 || f.bytes > MAX_BYTES) continue;
            if (f.modifiedMs < startMs - SLACK_BEFORE_MS || f.modifiedMs > end + SLACK_AFTER_MS) continue;
            long inName = timeInName(f.name, tz, startMs);
            long gap = inName > 0 ? Math.abs(inName - startMs) : Math.abs(f.modifiedMs - end);
            if (inName > 0 && gap > 3 * 60_000 && Math.abs(inName - end) > 3 * 60_000) continue;   // the name says another time
            boolean hasNumber = !digits.isEmpty() && f.name.replaceAll("\\D", "").contains(digits);
            long score = (hasNumber ? 0 : 10_000_000L) + gap;
            if (score < bestScore) { bestScore = score; best = f; }
        }
        return best;
    }
}
