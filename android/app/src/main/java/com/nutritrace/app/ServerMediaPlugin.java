package com.nutritrace.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import androidx.annotation.Nullable;

import com.getcapacitor.JSArray;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Pictures, audio and video from a plain-HTTP server, served from the app's
 * own origin (from TraceApps/nutritrace#194; the page side is
 * src/lib/server-media.js).
 *
 * The page is https://app.<app>.local. Chromium refuses mixed-content images,
 * audio and video from an IP address in every mode, MIXED_CONTENT_ALWAYS_ALLOW
 * included, so a server at http://192.168.1.20:3004 showed no pictures. The
 * page asks for https://app.<app>.local/_server-media/<encoded address>
 * instead, and this fetches the address and hands the answer back.
 *
 * Only plain http:// to an origin the page said Connect Anyway to (setOrigins,
 * kept across restarts), GET and HEAD, no redirects followed, and never as a
 * page of its own. Range and the person's cookies for that server go along,
 * as the WebView would have sent them; partial answers come back as 206 so
 * audio and video can seek. Every answer is sandboxed (no script, no
 * sniffing): it shares the app's origin, so an SVG or HTML file from the
 * server must never run as the app.
 *
 * The same file is in all four Trace apps, apart from the package line; keep
 * the copies identical.
 */
@CapacitorPlugin(name = "ServerMedia")
public class ServerMediaPlugin extends Plugin {
    static final String PATH = "/_server-media/";
    private static final String PREFS = "server_media";
    private static final String KEY = "origins";
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 30000;
    // Copied from the WebView's request to the server.
    private static final String[] REQUEST_HEADERS = { "Range", "Accept", "Accept-Language", "User-Agent" };
    // Copied from the server's answer to the WebView.
    private static final String[] RESPONSE_HEADERS = {
        "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control",
        "ETag", "Last-Modified", "Expires", "Content-Disposition",
    };

    private static volatile Set<String> sOrigins = null;

    @Override
    public void load() {
        loadSaved(getContext());
    }

    /** Read the kept list once, before the first page request needs it. */
    static void loadSaved(Context context) {
        if (sOrigins != null || context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        Set<String> kept = prefs.getStringSet(KEY, null);
        sOrigins = kept == null ? Collections.emptySet() : Collections.unmodifiableSet(new HashSet<>(kept));
    }

    @PluginMethod
    public void setOrigins(PluginCall call) {
        Set<String> next = new HashSet<>();
        JSArray list = call.getArray("origins");
        if (list != null) {
            for (int i = 0; i < list.length(); i++) {
                String key = originKey(list.optString(i, null));
                if (key != null) next.add(key);
            }
        }
        sOrigins = Collections.unmodifiableSet(next);
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putStringSet(KEY, next).apply();
        call.resolve();
    }

    /** "http://host:port" for a plain-HTTP address, or null for anything else. */
    @Nullable
    static String originKey(@Nullable String url) {
        if (url == null) return null;
        Uri u;
        try { u = Uri.parse(url.trim()); } catch (Throwable t) { return null; }
        if (!"http".equalsIgnoreCase(u.getScheme())) return null;
        String host = u.getHost();
        if (host == null || host.isEmpty() || u.getUserInfo() != null) return null;
        int port = u.getPort() == -1 ? 80 : u.getPort();
        return "http://" + host.toLowerCase(Locale.ROOT) + ":" + port;
    }

    static boolean allowed(@Nullable String url) {
        String key = originKey(url);
        Set<String> origins = sOrigins;
        return key != null && origins != null && origins.contains(key);
    }

    /**
     * The answer for a page request to {@link #PATH} on the app's own host,
     * or null when the request is anything else.
     */
    @Nullable
    public static WebResourceResponse intercept(WebResourceRequest request, @Nullable String ownHost) {
        Uri page = request.getUrl();
        String path = page.getEncodedPath();
        if (path == null || !path.startsWith(PATH)) return null;
        if (ownHost == null || !ownHost.equalsIgnoreCase(page.getHost())) return null;
        if (request.isForMainFrame()) return error(403, "Forbidden");
        String method = request.getMethod() == null ? "GET" : request.getMethod().toUpperCase(Locale.ROOT);
        if (!method.equals("GET") && !method.equals("HEAD")) return error(405, "Method Not Allowed");

        String target = Uri.decode(path.substring(PATH.length()));
        if (!allowed(target)) return error(403, "Forbidden");

        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(target).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod(method);
            conn.setUseCaches(false);
            Map<String, String> asked = request.getRequestHeaders();
            if (asked != null) {
                for (String name : REQUEST_HEADERS) {
                    String value = header(asked, name);
                    if (value != null) conn.setRequestProperty(name, value);
                }
            }
            String cookies = CookieManager.getInstance().getCookie(target);
            if (cookies != null && !cookies.isEmpty()) conn.setRequestProperty("Cookie", cookies);

            int code = conn.getResponseCode();
            // WebResourceResponse can't carry a redirect (3xx throws), and a
            // redirect is not followed anyway.
            if (code < 200 || code >= 300 && code < 400 || code > 599) {
                conn.disconnect();
                return error(502, "Bad Gateway");
            }
            InputStream body = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (body == null || method.equals("HEAD")) {
                if (body != null) body.close();
                body = new ByteArrayInputStream(new byte[0]);
            }

            String type = conn.getContentType();
            String mime = "application/octet-stream";
            String charset = null;
            if (type != null && !type.isEmpty()) {
                String[] parts = type.split(";");
                if (!parts[0].trim().isEmpty()) mime = parts[0].trim();
                for (int i = 1; i < parts.length; i++) {
                    String p = parts[i].trim();
                    if (p.toLowerCase(Locale.ROOT).startsWith("charset=")) charset = p.substring(8).trim();
                }
            }
            Map<String, String> headers = sandboxed();
            for (String name : RESPONSE_HEADERS) {
                String value = conn.getHeaderField(name);
                if (value != null) headers.put(name, value);
            }
            String reason = conn.getResponseMessage();
            if (reason == null || reason.trim().isEmpty()) reason = code == 206 ? "Partial Content" : "OK";

            // Closing the body hands the connection back for the next picture.
            WebResourceResponse response = new WebResourceResponse(mime, charset, body);
            response.setStatusCodeAndReasonPhrase(code, reason);
            response.setResponseHeaders(headers);
            return response;
        } catch (Throwable t) {
            if (conn != null) conn.disconnect();
            return error(502, "Bad Gateway");
        }
    }

    @Nullable
    private static String header(Map<String, String> headers, String name) {
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) return e.getValue();
        }
        return null;
    }

    private static WebResourceResponse error(int code, String reason) {
        WebResourceResponse r = new WebResourceResponse(
            "text/plain", "utf-8", new ByteArrayInputStream(reason.getBytes(StandardCharsets.UTF_8)));
        r.setStatusCodeAndReasonPhrase(code, reason);
        r.setResponseHeaders(sandboxed());
        return r;
    }

    /** No script, no plugins, no sniffing: a file, never a page of the app. */
    private static Map<String, String> sandboxed() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Security-Policy", "sandbox; default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'");
        headers.put("X-Content-Type-Options", "nosniff");
        return headers;
    }
}
