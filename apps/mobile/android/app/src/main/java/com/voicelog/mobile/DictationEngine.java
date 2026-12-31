package com.voicelog.mobile;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Turns speech into text with the same code as voice typing on the Mac (dictationEngine.ts), in a
 * hidden page. The page has the address of the Fennec app, so it sees the same keys and settings.
 */
final class DictationEngine {
    interface Listener {
        void onPreview(int id, String text);

        void onDone(int id, JSONObject result);

        void onFailed(int id, String message);
    }

    /** Must match the address of the app itself, or its saved keys are out of reach. */
    private static final String HOME = "https://localhost/";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final WebView web;
    /** Said before the page had loaded. Null once it has. */
    private List<String> waiting = new ArrayList<>();
    private boolean gone;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    DictationEngine(Context context, Listener listener) {
        this.listener = listener;
        web = new WebView(context);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        web.addJavascriptInterface(new Phone(), "FennecPhone");
        web.setWebViewClient(new LocalFiles(context.getApplicationContext()));
        web.loadUrl(HOME + "dictation.html");
    }

    /** Has to be on screen, if only as one pixel: Android slows down pages that are not. */
    WebView view() {
        return web;
    }

    boolean isGone() {
        return gone;
    }

    void start(int id) {
        run("fennec.start(" + id + ")");
    }

    void push(int id, byte[] pcm) {
        run("fennec.push(" + id + ",'" + Base64.encodeToString(pcm, Base64.NO_WRAP) + "')");
    }

    void finish(int id, byte[] wav, boolean heardSpeech, String app) {
        run("fennec.finish(" + id + ",'" + Base64.encodeToString(wav, Base64.NO_WRAP) + "'," + heardSpeech + ","
            + JSONObject.quote(app) + ")");
    }

    void cancel(int id) {
        run("fennec.cancel(" + id + ")");
    }

    void destroy() {
        gone = true;
        web.removeJavascriptInterface("FennecPhone");
        web.destroy();
    }

    private void run(String script) {
        if (gone) return;
        if (waiting != null) waiting.add(script);
        else web.evaluateJavascript(script, null);
    }

    private final class Phone {
        @JavascriptInterface
        public void ready() {
            main.post(() -> {
                if (waiting == null || gone) return;
                List<String> scripts = waiting;
                waiting = null;
                for (String script : scripts) web.evaluateJavascript(script, null);
            });
        }

        @JavascriptInterface
        public void preview(int id, String text) {
            main.post(() -> listener.onPreview(id, text));
        }

        @JavascriptInterface
        public void done(int id, String json) {
            main.post(() -> {
                try {
                    listener.onDone(id, new JSONObject(json));
                } catch (JSONException e) {
                    listener.onFailed(id, "The answer could not be read.");
                }
            });
        }

        @JavascriptInterface
        public void failed(int id, String message) {
            main.post(() -> listener.onFailed(id, message));
        }
    }

    /** Serves the files packed into the app, and nothing else. */
    private final class LocalFiles extends WebViewClient {
        private final Context context;

        LocalFiles(Context context) {
            this.context = context;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (!"localhost".equals(request.getUrl().getHost())) return null;
            String path = request.getUrl().getPath();
            try {
                return new WebResourceResponse(typeOf(path), "utf-8", context.getAssets().open("public" + path));
            } catch (IOException e) {
                return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", null, new ByteArrayInputStream(new byte[0]));
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            gone = true;
            return true;
        }
    }

    static String typeOf(String path) {
        if (path.endsWith(".js")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".html")) return "text/html";
        return "application/octet-stream";
    }
}
