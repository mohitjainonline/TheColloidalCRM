package com.thecolloidal.oneteam;

/** Phone number helpers (pure Java, unit-tested): the same rules as core's normPhone (+91 for 10-digit Indian numbers). */
public final class PhoneNumbers {
    private PhoneNumbers() {}

    /** +E.164 or null (empty, private, unreadable). */
    public static String normalize(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        String d = s.replaceAll("\\D", "");
        if (d.isEmpty()) return null;
        if (s.startsWith("+")) return d.length() >= 8 && d.length() <= 15 ? "+" + d : null;
        if (d.startsWith("00")) { d = d.substring(2); return d.length() >= 8 && d.length() <= 15 ? "+" + d : null; }
        if (d.length() == 11 && d.startsWith("0")) d = d.substring(1);
        if (d.length() == 10) return "+91" + d;
        if (d.length() == 12 && d.startsWith("91")) return "+" + d;
        return d.length() >= 8 && d.length() <= 15 ? "+" + d : null;
    }

    /** The last 10 digits (how recorder file names usually show a number), or "" when shorter. */
    public static String last10(String raw) {
        if (raw == null) return "";
        String d = raw.replaceAll("\\D", "");
        return d.length() >= 10 ? d.substring(d.length() - 10) : "";
    }
}
