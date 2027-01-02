package com.thecolloidal.oneteam;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Core's phone API with the device key (header x-one-device). HTTPS only; small timeouts; no cookies. */
final class ApiClient {
    static final class Response {
        final int status; final String body;
        Response(int status, String body) { this.status = status; this.body = body; }
    }

    private final String base; private final String key;
    ApiClient(String base, String key) { this.base = base; this.key = key; }

    Response send(String method, String path, String contentType, byte[] body, String fileName) throws IOException {
        URL url = new URL(base + path);
        if (!"https".equals(url.getProtocol()) && !BuildConfig.DEBUG) throw new IOException("https only");
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(15_000); c.setReadTimeout(120_000);
            c.setUseCaches(false);
            c.setRequestProperty("x-one-device", key);
            c.setRequestProperty("accept", "application/json");
            if (fileName != null) c.setRequestProperty("x-file-name", fileName.replaceAll("[^\\x20-\\x7E]", "_"));
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("content-type", contentType);
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream o = c.getOutputStream()) { o.write(body); }
            }
            int status = c.getResponseCode();
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            return new Response(status, in == null ? "" : read(in));
        } finally { c.disconnect(); }
    }

    Response json(String method, String path, String json) throws IOException {
        return send(method, path, "application/json", json.getBytes(StandardCharsets.UTF_8), null);
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream i = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192]; int n;
            while ((n = i.read(buf)) > 0 && out.size() < 1_000_000) out.write(buf, 0, n);
            return out.toString("UTF-8");
        }
    }
}
