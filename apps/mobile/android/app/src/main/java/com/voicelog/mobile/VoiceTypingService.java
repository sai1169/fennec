package com.voicelog.mobile;

import android.Manifest;
import android.accessibilityservice.AccessibilityService;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import androidx.core.app.NotificationCompat;
import java.util.Collections;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Voice typing in every app. Shows the button while a keyboard is open, listens when it is tapped or
 * held, and types the text at the cursor. Android starts this once the user has allowed it in
 * Settings, Accessibility.
 */
public class VoiceTypingService extends AccessibilityService implements VoiceBar.Actions, DictationEngine.Listener {
    private static final String STORE = "fennec_voice_typing";
    private static final int KEEP = 200;
    private static final long LONGEST_MS = 5 * 60_000;
    private static final long ANSWER_WITHIN_MS = 25_000;
    /** The engine takes about a second to load, so it stays a while after the keyboard is closed. */
    private static final long KEEP_ENGINE_MS = 3 * 60_000;

    private static final long FOLLOW_MS = 700;

    private static final int OFF_NOTE = 7301;

    private static volatile VoiceTypingService running;

    private enum State { IDLE, LISTENING, WORKING }

    private final Handler main = new Handler(Looper.getMainLooper());
    private Set<String> paymentApps = Collections.emptySet();
    private VoiceBar bar;
    private DictationEngine engine;
    private DictationMic mic;
    private State state = State.IDLE;
    private int id;
    private String app = "";
    private long startedAt;
    /** The last recording, for one more try if there was no answer. */
    private byte[] lastWav;
    private boolean canRetry;
    private boolean opensFennec;
    /** A message is on screen. */
    private boolean talking;

    private final Runnable look = this::updatePlace;
    private final Runnable tooLong = this::onFinish;
    private final Runnable noAnswer = () -> onFailed(id, "No answer.");
    private final Runnable dropEngine = this::closeEngine;
    private final Runnable messageOver = () -> {
        talking = canRetry = opensFennec = false;
        lastWav = null;
        settle();
    };
    private final BroadcastReceiver screenOff = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (state == State.LISTENING) onCancel();
        }
    };

    static boolean isOn() {
        return running != null;
    }

    static void turnOff() {
        VoiceTypingService service = running;
        if (service != null) service.main.post(service::disableSelf);
    }

    @Override
    protected void onServiceConnected() {
        running = this;
        bar = new VoiceBar(this, this);
        registerReceiver(screenOff, new IntentFilter(Intent.ACTION_SCREEN_OFF));
        paymentApps = PaymentApps.installed(this);
        getSystemService(NotificationManager.class).cancel(OFF_NOTE);
        AccessibilityNodeInfo open = getRootInActiveWindow();
        if (open != null && PaymentApps.isPaying(paymentApps, open.getPackageName(), null)) {
            stepAside();
            return;
        }
        updatePlace();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        close();
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        close();
        super.onDestroy();
    }

    private void close() {
        if (running == null) return;
        running = null;
        main.removeCallbacksAndMessages(null);
        if (mic != null) mic.stop();
        mic = null;
        if (bar != null) bar.remove();
        closeEngine();
        unregisterReceiver(screenOff);
    }

    @Override
    public void onInterrupt() {}

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event.getEventType() == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
            && PaymentApps.isPaying(paymentApps, event.getPackageName(), event.getClassName())) {
            stepAside();
            return;
        }
        // The keyboard slides in over several events
        main.removeCallbacks(look);
        main.postDelayed(look, 80);
    }

    /**
     * Gives up the permission before a payment. Android lets only the user give it back, so a note says
     * how. Merely hiding the button would leave Fennec able to see the payment, and the payment refused.
     */
    private void stepAside() {
        if (running == null) return;
        NotificationManager notes = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            notes.createNotificationChannel(
                new NotificationChannel("fennec_voice_typing", "Voice typing", NotificationManager.IMPORTANCE_LOW));
        }
        PendingIntent settings = PendingIntent.getActivity(this, 0,
            new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS), PendingIntent.FLAG_IMMUTABLE);
        String how = "Payment apps don't allow it. Still blocked? Restart your phone. Tap here to turn it on again after paying.";
        Notification note = new NotificationCompat.Builder(this, "fennec_voice_typing")
            .setSmallIcon(R.drawable.ic_voice_mic)
            .setContentTitle("Voice typing is off")
            .setContentText(how)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(how))
            .setContentIntent(settings)
            .setAutoCancel(true)
            .build();
        notes.notify(OFF_NOTE, note);
        disableSelf();
        close();
    }

    private void updatePlace() {
        if (bar == null) return;
        main.removeCallbacks(look);
        Point screen = new Point();
        Display display = ((WindowManager) getSystemService(WINDOW_SERVICE)).getDefaultDisplay();
        display.getRealSize(screen);
        int keyboardTop = -1;
        Rect r = new Rect();
        for (AccessibilityWindowInfo w : getWindows()) {
            if (w.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
            w.getBoundsInScreen(r);
            // Hardware keyboards leave a thin strip, which is not a keyboard to type on
            if (r.height() > screen.y / 8) keyboardTop = r.top;
        }
        boolean open = keyboardTop > 0;
        // The text box arrives after the keyboard, and grows with every line
        if (open) main.postDelayed(look, FOLLOW_MS);
        bar.setPlace(screen.x, screen.y, open ? aboveTextBox(keyboardTop, screen.y) : screen.y - screen.y / 12);
        if (state != State.IDLE || talking) return;
        if (open && !TextPlacer.isSecret(this)) {
            main.removeCallbacks(dropEngine);
            prepareEngine();
            bar.showButton();
        } else {
            bar.hide();
            if (engine != null) {
                main.removeCallbacks(dropEngine);
                main.postDelayed(dropEngine, KEEP_ENGINE_MS);
            }
        }
    }

    /** Chat apps have the text box and the send button right above the keyboard. Those stay free. */
    private int aboveTextBox(int keyboardTop, int screenHeight) {
        AccessibilityNodeInfo field = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (field == null || !field.isEditable()) return keyboardTop;
        Rect r = new Rect();
        field.getBoundsInScreen(r);
        return VoiceBar.floorAbove(keyboardTop, r.top, r.bottom, screenHeight);
    }

    private void prepareEngine() {
        if (engine != null && !engine.isGone()) return;
        closeEngine();
        try {
            engine = new DictationEngine(this, this);
            bar.holdEngine(engine.view());
        } catch (RuntimeException e) {
            // The system's web view is being updated right now
            engine = null;
        }
    }

    private void closeEngine() {
        if (bar != null) bar.holdEngine(null);
        if (engine != null) engine.destroy();
        engine = null;
    }

    /** Back to the button, or to nothing if the keyboard was closed. */
    private void settle() {
        state = State.IDLE;
        bar.hide();
        updatePlace();
    }

    private void say(String message, long forMs) {
        state = State.IDLE;
        talking = true;
        bar.showMessage(message);
        main.removeCallbacks(messageOver);
        main.postDelayed(messageOver, forMs);
    }

    // ---- what the user does

    @Override
    public void onStart(boolean held) {
        if (state != State.IDLE) return;
        main.removeCallbacks(messageOver);
        main.removeCallbacks(dropEngine);
        talking = canRetry = opensFennec = false;
        lastWav = null;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            opensFennec = true;
            say("Tap here and allow the microphone", 8000);
            return;
        }
        prepareEngine();
        if (engine == null) {
            say("Not ready yet. Try again.", 2500);
            return;
        }
        final int now = ++id;
        app = currentApp();
        mic = new DictationMic((pcm, level) -> {
            if (now != id || engine == null) return;
            bar.setLevel(level);
            engine.push(now, pcm);
        });
        try {
            mic.start();
        } catch (RuntimeException e) {
            mic = null;
            say(e.getMessage() == null ? "The microphone is not available." : e.getMessage(), 3500);
            return;
        }
        state = State.LISTENING;
        startedAt = System.currentTimeMillis();
        engine.start(now);
        bar.showListening(held);
        main.postDelayed(tooLong, LONGEST_MS);
    }

    @Override
    public void onFinish() {
        if (state != State.LISTENING) return;
        main.removeCallbacks(tooLong);
        DictationMic done = mic;
        mic = null;
        done.stop();
        if (done.wasBlocked()) {
            engine.cancel(id++);
            opensFennec = true;
            say("Android blocked the microphone. Tap to open Fennec, then try again.", 7000);
            return;
        }
        if (!done.heardSpeech()) {
            engine.cancel(id++);
            say("Didn't catch that. Try again.", 2200);
            return;
        }
        state = State.WORKING;
        bar.showWorking();
        lastWav = done.wav();
        // Sound recorded last is still on its way to the engine
        final int now = id;
        main.post(() -> ask(now));
    }

    private void ask(int now) {
        if (now != id || engine == null || lastWav == null) return;
        engine.finish(now, lastWav, true, app);
        main.removeCallbacks(noAnswer);
        main.postDelayed(noAnswer, ANSWER_WITHIN_MS + lastWav.length / 100);
    }

    @Override
    public void onCancel() {
        main.removeCallbacks(tooLong);
        main.removeCallbacks(noAnswer);
        if (mic != null) mic.stop();
        mic = null;
        if (engine != null) engine.cancel(id);
        id++;
        lastWav = null;
        settle();
    }

    @Override
    public void onMessageTapped() {
        main.removeCallbacks(messageOver);
        talking = false;
        if (opensFennec) {
            opensFennec = false;
            startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            settle();
        } else if (canRetry && lastWav != null) {
            canRetry = false;
            prepareEngine();
            if (engine == null) {
                settle();
                return;
            }
            state = State.WORKING;
            bar.showWorking();
            engine.start(++id);
            ask(id);
        } else {
            settle();
        }
    }

    // ---- what the engine answers

    @Override
    public void onPreview(int from, String text) {
        if (from == id && state == State.LISTENING) bar.setPreview(text);
    }

    @Override
    public void onDone(int from, JSONObject result) {
        if (from != id || state != State.WORKING) return;
        main.removeCallbacks(noAnswer);
        String text = result.optString("text").trim();
        lastWav = null;
        if (text.isEmpty()) {
            say("Didn't catch that. Try again.", 2200);
            return;
        }
        boolean typed = TextPlacer.place(this, text);
        remember(result, text);
        if (typed) settle();
        else say("Copied. Paste it where you like.", 3000);
    }

    @Override
    public void onFailed(int from, String message) {
        if (from != id || state != State.WORKING) return;
        main.removeCallbacks(noAnswer);
        if (engine != null) engine.cancel(id);
        id++;
        canRetry = lastWav != null;
        // What was said is kept until this message is gone
        say(message != null && message.contains("key") ? message : "No answer. Tap to try again.", 12_000);
    }

    private String currentApp() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null || root.getPackageName() == null) return "";
        try {
            PackageManager packages = getPackageManager();
            return packages.getApplicationLabel(packages.getApplicationInfo(root.getPackageName().toString(), 0)).toString();
        } catch (PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    // ---- the list of dictations, which Fennec collects when it is opened

    private void remember(JSONObject result, String text) {
        SharedPreferences store = getSharedPreferences(STORE, MODE_PRIVATE);
        try {
            JSONArray all = new JSONArray(store.getString("said", "[]"));
            all.put(new JSONObject(result.toString())
                .put("text", text)
                .put("at", startedAt)
                .put("seconds", Math.max(1, Math.round((System.currentTimeMillis() - startedAt) / 1000.0))));
            while (all.length() > KEEP) all.remove(0);
            store.edit().putString("said", all.toString()).apply();
        } catch (JSONException ignored) {
            // The text is typed already. Only the list misses it.
        }
    }

    static String said(Context context) {
        return context.getSharedPreferences(STORE, MODE_PRIVATE).getString("said", "[]");
    }

    /** Removes what Fennec has saved, up to and including the one spoken at `upTo`. */
    static void forget(Context context, long upTo) {
        SharedPreferences store = context.getSharedPreferences(STORE, MODE_PRIVATE);
        try {
            JSONArray all = new JSONArray(store.getString("said", "[]"));
            JSONArray left = new JSONArray();
            for (int i = 0; i < all.length(); i++) {
                if (all.getJSONObject(i).getLong("at") > upTo) left.put(all.get(i));
            }
            store.edit().putString("said", left.toString()).apply();
        } catch (JSONException e) {
            store.edit().remove("said").apply();
        }
    }
}
