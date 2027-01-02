package com.thecolloidal.oneteam;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Calendar;
import java.util.List;
import java.util.TimeZone;
import org.junit.Test;

/** Local JVM tests (./gradlew testTeamDebugUnitTest in CI): number rules, file-name times, picking the right recording. */
public class RecordingMatcherTest {
    private static final TimeZone IST = TimeZone.getTimeZone("Asia/Kolkata");

    private static long at(int y, int mo, int d, int h, int mi, int s) {
        Calendar c = Calendar.getInstance(IST); c.clear(); c.set(y, mo - 1, d, h, mi, s); return c.getTimeInMillis();
    }
    private static RecordingMatcher.Candidate f(String name, long modified) { return new RecordingMatcher.Candidate(name, modified, 120_000, name); }

    @Test public void phoneNumbers() {
        assertEquals("+919876543210", PhoneNumbers.normalize("98765 43210"));
        assertEquals("+919876543210", PhoneNumbers.normalize("+91 98765-43210"));
        assertEquals("+919876543210", PhoneNumbers.normalize("09876543210"));
        assertEquals("+14155550100", PhoneNumbers.normalize("+1 415 555 0100"));
        assertNull(PhoneNumbers.normalize("Private"));
        assertNull(PhoneNumbers.normalize(null));
        assertEquals("9876543210", PhoneNumbers.last10("+91 98765 43210"));
        assertEquals("", PhoneNumbers.last10("12345"));
    }

    @Test public void timesInFileNames() {
        long t = at(2026, 12, 30, 10, 15, 30);
        assertEquals(t, RecordingMatcher.timeInName("Call recording Mehta_261230_101530.m4a", IST, t));                 // Samsung
        assertEquals(t, RecordingMatcher.timeInName("98765 43210(9876543210)_20261230101530.mp3", IST, t));            // MIUI
        assertEquals(at(2026, 12, 30, 10, 15, 0), RecordingMatcher.timeInName("9876543210-2612301015.m4a", IST, t));  // ColorOS
        assertEquals(t, RecordingMatcher.timeInName("Mehta 2026-12-30 10-15-30.amr", IST, t));
        assertEquals(-1, RecordingMatcher.timeInName("voice note.mp3", IST, t));
    }

    @Test public void audioTypes() {
        assertTrue(RecordingMatcher.isAudio("a.M4A"));
        assertFalse(RecordingMatcher.isAudio("a.jpg"));
        assertEquals("audio/mpeg", RecordingMatcher.mimeOf("x.mp3"));
        assertEquals("audio/amr", RecordingMatcher.mimeOf("x.awb"));
    }

    @Test public void picksTheRightFile() {
        long start = at(2026, 12, 30, 10, 15, 30); long dur = 185;       // ends 10:18:35
        RecordingMatcher.Candidate right = f("Call recording 98765 43210_261230_101530.m4a", start + dur * 1000 + 2_000);
        List<RecordingMatcher.Candidate> files = Arrays.asList(
            f("Call recording 91234 56789_261230_101000.m4a", start - 5 * 60_000),   // an earlier call
            f("photo.jpg", start + 10_000),                                          // not audio
            f("Call recording Gupta_261230_101540.m4a", start + dur * 1000 + 3_000), // same time, other number in the name? no number: second best
            right);
        assertSame(right, RecordingMatcher.best(files, "+919876543210", start, dur, IST));
        // without the number in any name: the nearest time wins
        RecordingMatcher.Candidate named = f("Mehta_261230_101531.m4a", start + dur * 1000 + 1_000);
        assertSame(named, RecordingMatcher.best(Arrays.asList(f("Other_261230_102500.m4a", start + 12 * 60_000), named), "+919876543210", start, dur, IST));
        // nothing in the time window, or too big
        assertNull(RecordingMatcher.best(Arrays.asList(f("9876543210_old.mp3", start - 3_600_000)), "+919876543210", start, dur, IST));
        assertNull(RecordingMatcher.best(Arrays.asList(new RecordingMatcher.Candidate("9876543210.mp3", start + 1000, RecordingMatcher.MAX_BYTES + 1, null)), "+919876543210", start, dur, IST));
        // the name says another time (a later call with the same number), even if changed in the window: not this call
        assertNull(RecordingMatcher.best(Arrays.asList(f("9876543210_20261230113000.mp3", start + 60_000)), "+919876543210", start, dur, IST));
    }

    @Test public void folderSuggestions() {
        assertEquals("Recordings/Call", RecordingFolders.suggest("samsung").get(0));
        assertEquals("MIUI/sound_recorder/call_rec", RecordingFolders.suggest("Xiaomi").get(0));
        assertTrue(RecordingFolders.suggest("HONOR").contains("Sounds/CallRecord"));
        assertTrue(RecordingFolders.suggest("Unknown maker").size() > 10);
        assertTrue(RecordingFolders.suggest("Google").size() > 10);   // Google Phone: nothing readable; the picker opens at the top
    }
}
