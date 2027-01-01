package com.voicelog.mobile;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import java.util.List;
import java.util.concurrent.Executors;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

import org.json.JSONObject;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "VoiceLogAudio",
    permissions = {
        @Permission(alias = "audio", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "bluetooth", strings = { Manifest.permission.BLUETOOTH_CONNECT }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class VoiceLogAudioPlugin extends Plugin implements VoiceLogRecordingService.ServiceEventListener, VoiceLogSyncService.SyncEventListener {
    private static volatile VoiceLogAudioPlugin instance;
    private static volatile PluginCall pendingGoogleAuthCall;
    private static volatile JSObject pendingGoogleAuthTokens;

    private VoiceLogQueueDb queueDb;
    private volatile ServerSocket activeAuthSocket;
    private int lastRecoveredCount = 0;
    private AudioManager audioManager;
    private Object modeChangedListener;
    private volatile boolean lastCallActive = false;
    private volatile String lastCallLabel = null;

    @Override
    public void load() {
        instance = this;
        queueDb = VoiceLogQueueDb.get(getContext());
        SelfUpdater.scheduleNightly(getContext());
        lastRecoveredCount = queueDb.recoverInterruptedJournal();
        VoiceLogRecordingService.setListener(this);
        VoiceLogSyncService.setSyncListener(this);
        audioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        startCallModeWatcher();
        if (queueDb.countPending() > 0 && VoiceLogBackgroundProcessor.hasConfiguredApiKeys(getContext())) {
            VoiceLogSyncService.enqueueDrain(getContext());
        }
    }

    private void startCallModeWatcher() {
        if (audioManager == null) return;
        checkAndEmitCallState(audioManager.getMode());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                AudioManager.OnModeChangedListener l = mode -> checkAndEmitCallState(mode);
                modeChangedListener = l;
                audioManager.addOnModeChangedListener(Executors.newSingleThreadExecutor(), l);
            } catch (Exception ignored) {
            }
        }
    }

    private void checkAndEmitCallState(int mode) {
        // Ignore MODE_IN_COMMUNICATION when Fennec itself activated it for Bluetooth headset recording
        if (VoiceLogRecordingService.isHoldingCommunicationMode()) {
            return;
        }
        boolean inCall = (mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION);
        String label = mode == AudioManager.MODE_IN_CALL
            ? "Phone Call"
            : (mode == AudioManager.MODE_IN_COMMUNICATION ? "App Call (WhatsApp / Discord / Meet)" : null);

        if (inCall != lastCallActive || (label != null && !label.equals(lastCallLabel))) {
            lastCallActive = inCall;
            lastCallLabel = label;
            JSObject payload = new JSObject();
            payload.put("active", inCall);
            if (label != null) payload.put("appName", label);
            notifyListeners("callDetected", payload);
        }
    }

    @PluginMethod
    public void getActiveCallStatus(PluginCall call) {
        if (audioManager != null) {
            checkAndEmitCallState(audioManager.getMode());
        }
        JSObject res = new JSObject();
        res.put("active", lastCallActive);
        res.put("appName", lastCallLabel);
        call.resolve(res);
    }

    @PluginMethod
    public void setSpeakerphone(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        boolean ok = false;
        try {
            if (audioManager != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (enabled) {
                        List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
                        for (AudioDeviceInfo d : devices) {
                            if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                                ok = audioManager.setCommunicationDevice(d);
                                break;
                            }
                        }
                    } else {
                        audioManager.clearCommunicationDevice();
                        ok = true;
                    }
                } else {
                    audioManager.setSpeakerphoneOn(enabled);
                    ok = true;
                }
            }
        } catch (Exception ignored) {
        }
        JSObject res = new JSObject();
        res.put("ok", ok);
        res.put("enabled", enabled);
        call.resolve(res);
    }

    /** How long a started sign-in may take. */
    private static final long AUTH_LASTS_MS = 10 * 60_000L;

    /**
     * Takes over a sign-in that was finished in the browser. Any app or web page can send this, so it only
     * counts with the secret of the sign-in that was started here.
     */
    public static void handleAuthReturnIntent(Context context, Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data == null || !"fennec".equals(data.getScheme()) || !"auth-return".equals(data.getHost())) {
            return;
        }
        String fragment = data.getEncodedFragment();
        if (fragment == null || fragment.isEmpty()) {
            fragment = data.getEncodedQuery();
        }
        if (fragment == null || fragment.isEmpty()) return;

        JSObject tokens = new JSObject();
        String secret = "";
        for (String pair : fragment.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String k = Uri.decode(pair.substring(0, eq));
            String v = Uri.decode(pair.substring(eq + 1));
            if (("idToken".equals(k) || "accessToken".equals(k) || "email".equals(k)) && !v.isEmpty()) {
                tokens.put(k, v);
            } else if ("secret".equals(k)) {
                secret = v;
            }
        }
        if (!tokens.has("idToken") && !tokens.has("accessToken")) return;
        // Kept on disk, because Android may close Fennec while the browser is open
        SharedPreferences started = context.getSharedPreferences("fennec_sign_in", Context.MODE_PRIVATE);
        boolean ours = isOurSignIn(started.getString("secret", ""), started.getLong("at", 0), secret, System.currentTimeMillis());
        if (!ours) return;
        started.edit().clear().apply();

        PluginCall call = pendingGoogleAuthCall;
        pendingGoogleAuthCall = null;
        if (call != null) {
            call.resolve(tokens);
            return;
        }
        pendingGoogleAuthTokens = tokens;
        VoiceLogAudioPlugin active = instance;
        if (active != null) {
            active.notifyListeners("googleAuthCallback", tokens);
        }
    }

    static boolean isOurSignIn(String expected, long startedAt, String given, long now) {
        return !expected.isEmpty() && expected.equals(given) && now >= startedAt && now - startedAt < AUTH_LASTS_MS;
    }

    @PluginMethod
    public void isRecordingActive(PluginCall call) {
        JSObject res = new JSObject();
        res.put("active", VoiceLogRecordingService.isRunning());
        res.put("sessionId", VoiceLogRecordingService.getActiveSessionId());
        call.resolve(res);
    }

    @PluginMethod
    public void checkRecoveredChunks(PluginCall call) {
        int extra = queueDb != null ? queueDb.recoverInterruptedJournal() : 0;
        int total = lastRecoveredCount + extra;
        lastRecoveredCount = 0;
        JSObject res = new JSObject();
        res.put("recoveredCount", total);
        call.resolve(res);
    }

    @PluginMethod
    public void consumePendingGoogleAuth(PluginCall call) {
        JSObject tokens = pendingGoogleAuthTokens;
        pendingGoogleAuthTokens = null;
        JSObject res = new JSObject();
        if (tokens != null) {
            res.put("idToken", tokens.optString("idToken", null));
            res.put("accessToken", tokens.optString("accessToken", null));
            res.put("email", tokens.optString("email", null));
        }
        call.resolve(res);
    }

    @PluginMethod
    public void startRecording(PluginCall call) {
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            requestPermissionForAlias("audio", call, "onAudioPermissionResult");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && getPermissionState("bluetooth") != PermissionState.GRANTED) {
            requestPermissionForAlias("bluetooth", call, "onBluetoothPermResult");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "onOptionalPermResult");
            return;
        }
        launchForegroundRecorder(call);
    }

    @PermissionCallback
    private void onAudioPermissionResult(PluginCall call) {
        if (getPermissionState("audio") == PermissionState.GRANTED) {
            startRecording(call);
        } else {
            call.reject("Microphone permission is required to record audio.");
        }
    }

    @PermissionCallback
    private void onBluetoothPermResult(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "onOptionalPermResult");
            return;
        }
        launchForegroundRecorder(call);
    }

    @PermissionCallback
    private void onOptionalPermResult(PluginCall call) {
        // Proceed even if Bluetooth or notification permission was declined
        launchForegroundRecorder(call);
    }

    private void launchForegroundRecorder(PluginCall call) {
        String sessionId = call.getString("sessionId", "android-" + System.currentTimeMillis());
        int chunkSec = call.getInt("chunkDurationSec", 12);
        String routingMode = call.getString("routingMode", "auto_bluetooth_and_room");
        boolean liveStream = Boolean.TRUE.equals(call.getBoolean("liveStream", false));
        double initialOffsetSec = call.getDouble("initialOffsetSec", 0.0);
        int initialChunkIndex = call.getInt("initialChunkIndex", 0);

        Intent intent = new Intent(getContext(), VoiceLogRecordingService.class);
        intent.setAction(VoiceLogRecordingService.ACTION_START);
        intent.putExtra(VoiceLogRecordingService.EXTRA_SESSION_ID, sessionId);
        intent.putExtra(VoiceLogRecordingService.EXTRA_CHUNK_SEC, chunkSec);
        intent.putExtra(VoiceLogRecordingService.EXTRA_ROUTING_MODE, routingMode);
        intent.putExtra(VoiceLogRecordingService.EXTRA_LIVE_STREAM, liveStream);
        intent.putExtra(VoiceLogRecordingService.EXTRA_INITIAL_OFFSET_SEC, Math.max(0.0, initialOffsetSec));
        intent.putExtra(VoiceLogRecordingService.EXTRA_INITIAL_CHUNK_INDEX, Math.max(0, initialChunkIndex));
        ContextCompat.startForegroundService(getContext(), intent);

        JSObject res = new JSObject();
        res.put("activeInputName", VoiceLogRecordingService.getActiveInputName());
        res.put("isBluetoothConnected", VoiceLogRecordingService.isBluetoothActive());
        res.put("channelCount", VoiceLogRecordingService.getActiveChannelCount());
        res.put("routingMode", routingMode);
        call.resolve(res);
    }

    @PluginMethod
    public void stopRecording(PluginCall call) {
        if (VoiceLogRecordingService.isRunning()) {
            try {
                Intent intent = new Intent(getContext(), VoiceLogRecordingService.class);
                intent.setAction(VoiceLogRecordingService.ACTION_STOP);
                getContext().startService(intent);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void ackLiveStream(PluginCall call) {
        VoiceLogRecordingService.markLiveStreamAck();
        call.resolve();
    }

    @PluginMethod
    public void syncBackgroundConfig(PluginCall call) {
        String configJson = call.getString("configJson", "");
        if (configJson != null && !configJson.isEmpty()) {
            VoiceLogBackgroundProcessor.saveConfigJson(getContext(), configJson);
            if (queueDb != null && queueDb.countPending() > 0
                && VoiceLogBackgroundProcessor.hasConfiguredApiKeys(getContext())) {
                VoiceLogSyncService.enqueueDrain(getContext());
            }
        }
        JSObject res = new JSObject();
        res.put("nativeActive", VoiceLogBackgroundProcessor.hasConfiguredApiKeys(getContext()));
        call.resolve(res);
    }

    @PluginMethod
    public void registerSessionMeta(PluginCall call) {
        if (queueDb != null) {
            String sessionId = call.getString("sessionId", "");
            String title = call.getString("title", "Meeting");
            String mode = call.getString("mode", "meeting");
            Long startedAtObj = call.getLong("startedAt", System.currentTimeMillis());
            String tagsJson = call.getString("tagsJson", "[]");
            String status = call.getString("status", "recording");
            Long endedAtObj = call.getLong("endedAt", 0L);
            Integer durObj = call.getInt("durationSec", 0);
            queueDb.upsertSessionMeta(
                sessionId,
                title,
                mode,
                startedAtObj != null ? startedAtObj : System.currentTimeMillis(),
                tagsJson,
                status,
                endedAtObj != null ? endedAtObj : 0L,
                durObj != null ? durObj : 0
            );
        }
        call.resolve();
    }

    @PluginMethod
    public void triggerBackgroundSync(PluginCall call) {
        boolean active = VoiceLogBackgroundProcessor.hasConfiguredApiKeys(getContext());
        int pending = queueDb != null ? queueDb.countPending() : 0;
        if (active && pending > 0 && Boolean.TRUE.equals(call.getBoolean("retryNow", false))) {
            queueDb.retryAllNow();
        }
        if (active && pending > 0 && queueDb.countDue() > 0) {
            VoiceLogSyncService.enqueueDrain(getContext());
        }
        JSObject res = new JSObject();
        res.put("nativeActive", active);
        res.put("pendingCount", pending);
        call.resolve(res);
    }

    @PluginMethod
    public void listCompletedResults(PluginCall call) {
        JSObject res = new JSObject();
        // A few at a time: each one carries its audio, and a whole day at once would run out of memory
        res.put("results", queueDb != null ? queueDb.listCompletedResults(8) : new JSArray());
        call.resolve(res);
    }

    @PluginMethod
    public void ackCompletedResult(PluginCall call) {
        String chunkId = call.getString("chunkId");
        if (chunkId == null || chunkId.isEmpty()) {
            call.reject("chunkId is required");
            return;
        }
        queueDb.ackCompletedResult(chunkId);
        call.resolve();
    }

    @PluginMethod
    public void getAudioDeviceStatus(PluginCall call) {
        JSObject res = new JSObject();
        res.put("activeInputName", VoiceLogRecordingService.getActiveInputName());
        res.put("isBluetoothConnected", VoiceLogRecordingService.isBluetoothActive());
        res.put("channelCount", VoiceLogRecordingService.getActiveChannelCount());
        res.put("routingMode", VoiceLogRecordingService.getActiveRoutingMode());
        call.resolve(res);
    }

    @PluginMethod
    public void listPendingChunks(PluginCall call) {
        JSArray chunks = queueDb.listPending();
        JSObject res = new JSObject();
        res.put("chunks", chunks);
        call.resolve(res);
    }

    @PluginMethod
    public void readChunkAudioBase64(PluginCall call) {
        String chunkId = call.getString("chunkId");
        if (chunkId == null || chunkId.isEmpty()) {
            call.reject("chunkId is required");
            return;
        }
        try {
            String b64 = queueDb.readChunkBase64(chunkId);
            JSObject res = new JSObject();
            res.put("base64", b64);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("Failed reading chunk: " + e.getMessage());
        }
    }

    @PluginMethod
    public void completeChunk(PluginCall call) {
        String chunkId = call.getString("chunkId");
        boolean deleteAudio = Boolean.TRUE.equals(call.getBoolean("deleteAudio", true));
        if (chunkId != null) {
            queueDb.completeChunk(chunkId, deleteAudio);
        }
        call.resolve();
    }

    /**
     * Saves a file to the phone's Downloads in parts. The first call returns an id for the rest.
     * Android 10+ uses the shared Downloads folder; older versions use the app's own one.
     */
    private final java.util.concurrent.ExecutorService updater = Executors.newSingleThreadExecutor();
    private volatile File readyUpdate;
    private final java.util.concurrent.ExecutorService audioPacker = Executors.newSingleThreadExecutor();
    private final java.util.concurrent.ExecutorService downloads = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void saveDownloadPart(PluginCall call) {
        final String name = call.getString("name", "meeting").replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "-");
        final String mime = call.getString("mimeType", "application/octet-stream");
        final String base64 = call.getString("base64", "");
        final String id = call.getString("id");
        final boolean last = Boolean.TRUE.equals(call.getBoolean("last", false));
        downloads.execute(() -> {
            // Collected in a private file first, so a download that stops halfway never leaves a broken
            // file in the user's Downloads folder.
            File part = null;
            try {
                File dir = new File(getContext().getCacheDir(), "downloads");
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
                if (id == null) {
                    File[] leftovers = dir.listFiles();
                    //noinspection ResultOfMethodCallIgnored
                    if (leftovers != null) for (File f : leftovers) f.delete();
                }
                String partName = id != null ? new File(id).getName() : "part-" + System.currentTimeMillis();
                part = new File(dir, partName);
                try (OutputStream out = new java.io.FileOutputStream(part, true)) {
                    out.write(android.util.Base64.decode(base64, android.util.Base64.DEFAULT));
                }
                JSObject res = new JSObject();
                res.put("id", partName);
                res.put("name", last ? publishDownload(part, name, mime) : name);
                call.resolve(res);
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                if (part != null) part.delete();
                call.reject("Could not save the file: " + e.getMessage());
            }
        });
    }

    /** Whether the floating button for voice typing is on. */
    @PluginMethod
    public void voiceTypingStatus(PluginCall call) {
        JSObject res = new JSObject();
        res.put("on", VoiceTypingService.isOn());
        call.resolve(res);
    }

    /** Asks for the microphone if needed, then opens the page where Android lets the user turn it on. */
    @PluginMethod
    public void turnOnVoiceTyping(PluginCall call) {
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            requestPermissionForAlias("audio", call, "voiceTypingMicCallback");
            return;
        }
        String service = new android.content.ComponentName(getContext(), VoiceTypingService.class).flattenToString();
        android.os.Bundle point = new android.os.Bundle();
        point.putString(":settings:fragment_args_key", service);
        // The extras only make some phones scroll to Fennec. Others ignore them.
        getActivity().startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)
            .putExtra(":settings:fragment_args_key", service)
            .putExtra(":settings:show_fragment_args", point));
        android.widget.Toast.makeText(getContext(), "Open Installed apps, then Fennec voice typing, and turn it on",
            android.widget.Toast.LENGTH_LONG).show();
        call.resolve();
    }

    @PermissionCallback
    private void voiceTypingMicCallback(PluginCall call) {
        if (getPermissionState("audio") == PermissionState.GRANTED) turnOnVoiceTyping(call);
        else call.reject("Fennec needs the microphone to hear you.");
    }

    @PluginMethod
    public void turnOffVoiceTyping(PluginCall call) {
        VoiceTypingService.turnOff();
        call.resolve();
    }

    /** What was dictated in other apps since Fennec last looked. */
    @PluginMethod
    public void listDictations(PluginCall call) {
        JSObject res = new JSObject();
        res.put("json", VoiceTypingService.said(getContext()));
        call.resolve(res);
    }

    @PluginMethod
    public void ackDictations(PluginCall call) {
        VoiceTypingService.forget(getContext(), call.getLong("upTo", 0L));
        call.resolve();
    }

    /** Downloads a newer version if there is one, and says which. */
    @PluginMethod
    public void checkUpdate(PluginCall call) {
        updater.execute(() -> {
            try {
                SelfUpdater.Update update = SelfUpdater.find(getContext());
                if (update != null) {
                    readyUpdate = SelfUpdater.download(getContext(), update);
                }
                JSObject res = new JSObject();
                res.put("version", update != null ? update.version : null);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    /** Installs the downloaded version. The first time, Android wants the user to allow this. */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        updater.execute(() -> {
            JSObject res = new JSObject();
            try {
                if (readyUpdate == null) throw new java.io.IOException("There is no update to install.");
                if (VoiceLogRecordingService.isRunning()) throw new java.io.IOException("Fennec is recording. Update afterwards.");
                boolean allowed = SelfUpdater.mayInstall(getContext());
                res.put("needsPermission", !allowed);
                if (allowed) {
                    SelfUpdater.install(getContext(), readyUpdate, true);
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    getActivity().startActivity(new Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    ));
                }
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    /** Compresses one .wav to .m4a, about a tenth of the size. */
    @PluginMethod
    public void compressAudio(PluginCall call) {
        final String base64 = call.getString("base64", "");
        audioPacker.execute(() -> {
            File wav = null;
            File m4a = null;
            try {
                wav = File.createTempFile("pack", ".wav", getContext().getCacheDir());
                m4a = new File(wav.getPath() + ".m4a");
                try (OutputStream out = new java.io.FileOutputStream(wav)) {
                    out.write(android.util.Base64.decode(base64, android.util.Base64.DEFAULT));
                }
                AudioCompressor.wavToM4a(wav, m4a, 32_000);
                JSObject res = new JSObject();
                res.put("base64", android.util.Base64.encodeToString(queueDb.readFileBytes(m4a.getPath()), android.util.Base64.NO_WRAP));
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Could not compress the audio: " + e.getMessage());
            } finally {
                //noinspection ResultOfMethodCallIgnored
                if (wav != null) wav.delete();
                //noinspection ResultOfMethodCallIgnored
                if (m4a != null) m4a.delete();
            }
        });
    }

    /** Moves a finished file to Downloads and returns its final name. Long WAVs become compact .m4a. */
    private String publishDownload(File part, String name, String mime) throws java.io.IOException {
        File source = part;
        if (name.endsWith(".wav")) {
            File m4a = new File(part.getParentFile(), part.getName() + ".m4a");
            try {
                AudioCompressor.wavToM4a(part, m4a, 48_000);
                source = m4a;
                name = name.substring(0, name.length() - 4) + ".m4a";
                mime = "audio/mp4";
            } catch (java.io.IOException e) {
                // Keep the larger WAV rather than fail the download
            }
        }
        android.content.ContentResolver resolver = getContext().getContentResolver();
        Uri uri;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            android.content.ContentValues v = new android.content.ContentValues();
            v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name);
            v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mime);
            v.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1);
            uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
        } else {
            uri = Uri.fromFile(new File(getContext().getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS), name));
        }
        if (uri == null) throw new java.io.IOException("Downloads folder is not available");
        boolean copied = false;
        try (java.io.InputStream in = new java.io.FileInputStream(source);
             OutputStream out = resolver.openOutputStream(uri)) {
            if (out == null) throw new java.io.IOException("Could not open the file");
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
            copied = true;
        } finally {
            if (!copied && "content".equals(uri.getScheme())) resolver.delete(uri, null, null);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            android.content.ContentValues done = new android.content.ContentValues();
            done.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
        }
        //noinspection ResultOfMethodCallIgnored
        part.delete();
        //noinspection ResultOfMethodCallIgnored
        if (source != part) source.delete();
        return name;
    }

    @PluginMethod
    public void failChunk(PluginCall call) {
        String chunkId = call.getString("chunkId");
        String err = call.getString("error", "unknown error");
        if (chunkId != null) {
            queueDb.failChunk(chunkId, err);
        }
        call.resolve();
    }

    @PluginMethod
    public void consumeBootstrapConfig(PluginCall call) {
        JSObject res = new JSObject();
        try {
            File f = new File(getContext().getFilesDir(), "fennec_import_keys.json");
            if (!f.exists()) {
                res.put("json", (Object) null);
                call.resolve(res);
                return;
            }
            byte[] buf = new byte[(int) f.length()];
            try (FileInputStream fis = new FileInputStream(f)) {
                int read = 0;
                while (read < buf.length) {
                    int n = fis.read(buf, read, buf.length - read);
                    if (n < 0) break;
                    read += n;
                }
            }
            // Immediately wipe the one-time import file after reading
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            res.put("json", new String(buf, StandardCharsets.UTF_8));
            call.resolve(res);
        } catch (Exception e) {
            res.put("json", (Object) null);
            call.resolve(res);
        }
    }

    @PluginMethod
    public void signInWithGoogleViaBrowser(PluginCall call) {
        String configJsonRaw = call.getString("firebaseConfigJson", "");
        if (configJsonRaw == null || configJsonRaw.trim().isEmpty()) {
            call.reject("Missing Firebase configuration JSON.");
            return;
        }

        final String safeConfigJson;
        final String projectLabel;
        try {
            JSONObject cfg = new JSONObject(configJsonRaw);
            projectLabel = escapeHtml(cfg.optString("projectId", "firebase"));
            safeConfigJson = cfg.toString()
                .replace("<", "\\u003c")
                .replace(">", "\\u003e")
                .replace("&", "\\u0026");
        } catch (Exception e) {
            call.reject("Invalid Firebase config JSON: " + e.getMessage());
            return;
        }

        try {
            if (activeAuthSocket != null && !activeAuthSocket.isClosed()) {
                try { activeAuthSocket.close(); } catch (Exception ignored) {}
            }
            pendingGoogleAuthCall = call;
            pendingGoogleAuthTokens = null;
            final ServerSocket server = new ServerSocket(0, 8, java.net.InetAddress.getByName("127.0.0.1"));
            server.setSoTimeout(500);
            activeAuthSocket = server;
            final int port = server.getLocalPort();
            final String secret = java.util.UUID.randomUUID().toString();
            getContext().getSharedPreferences("fennec_sign_in", Context.MODE_PRIVATE).edit()
                .putString("secret", secret).putLong("at", System.currentTimeMillis()).apply();
            final String html = buildGoogleAuthHtml(safeConfigJson, projectLabel, secret);
            final AtomicBoolean done = new AtomicBoolean(false);
            final long deadline = System.currentTimeMillis() + 180_000L;

            Thread serverThread = new Thread(() -> {
                try {
                    while (!done.get() && !server.isClosed() && System.currentTimeMillis() < deadline) {
                        Socket client = null;
                        try {
                            client = server.accept();
                            handleAuthHttpClient(client, html, "localhost:" + port, secret, call, done);
                        } catch (SocketTimeoutException ignored) {
                        } catch (Exception ex) {
                            if (!done.get() && server.isClosed()) break;
                        } finally {
                            if (client != null) {
                                try { client.close(); } catch (Exception ignored) {}
                            }
                        }
                    }
                    if (!done.get() && pendingGoogleAuthCall == call) {
                        pendingGoogleAuthCall = null;
                        call.reject("Google sign-in timed out before completion.");
                    }
                } finally {
                    try { server.close(); } catch (Exception ignored) {}
                }
            }, "fennec-google-auth-loopback");
            serverThread.setDaemon(true);
            serverThread.start();

            Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse("http://localhost:" + port + "/"));
            browserIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(browserIntent);
        } catch (Exception e) {
            call.reject("Could not launch Google sign-in browser: " + e.getMessage());
        }
    }

    private void handleAuthHttpClient(Socket client, String html, String here, String secret, PluginCall call, AtomicBoolean done) throws Exception {
        client.setSoTimeout(5000);
        InputStream in = new BufferedInputStream(client.getInputStream());
        ByteArrayOutputStream raw = new ByteArrayOutputStream();
        byte[] buf = new byte[2048];
        int headerEnd = -1;

        while (headerEnd < 0 && raw.size() < 65536) {
            int n = in.read(buf);
            if (n < 0) break;
            raw.write(buf, 0, n);
            byte[] cur = raw.toByteArray();
            for (int i = 0; i <= cur.length - 4; i++) {
                if (cur[i] == '\r' && cur[i + 1] == '\n' && cur[i + 2] == '\r' && cur[i + 3] == '\n') {
                    headerEnd = i + 4;
                    break;
                }
            }
        }
        if (headerEnd < 0) return;

        byte[] allBytes = raw.toByteArray();
        String headers = new String(allBytes, 0, headerEnd, StandardCharsets.UTF_8);
        String[] lines = headers.split("\r\n");
        if (lines.length == 0) return;
        String[] reqParts = lines[0].split(" ");
        if (reqParts.length < 2) return;
        String method = reqParts[0];
        String path = reqParts[1];

        int contentLength = 0;
        String host = "";
        String given = "";
        for (int i = 1; i < lines.length; i++) {
            int idx = lines[i].indexOf(':');
            if (idx > 0 && lines[i].substring(0, idx).trim().equalsIgnoreCase("host")) host = lines[i].substring(idx + 1).trim();
            if (idx > 0 && lines[i].substring(0, idx).trim().equalsIgnoreCase("x-fennec-secret")) given = lines[i].substring(idx + 1).trim();
            if (idx > 0 && lines[i].substring(0, idx).trim().equalsIgnoreCase("content-length")) {
                try {
                    contentLength = Math.min(1048576, Integer.parseInt(lines[i].substring(idx + 1).trim()));
                } catch (NumberFormatException ignored) {}
            }
        }

        ByteArrayOutputStream bodyStream = new ByteArrayOutputStream();
        int extra = allBytes.length - headerEnd;
        if (extra > 0) {
            bodyStream.write(allBytes, headerEnd, Math.min(extra, contentLength));
        }
        while (bodyStream.size() < contentLength) {
            int n = in.read(buf);
            if (n < 0) break;
            int toWrite = Math.min(n, contentLength - bodyStream.size());
            bodyStream.write(buf, 0, toWrite);
        }

        OutputStream out = client.getOutputStream();
        boolean answer = "POST".equals(method) && "/complete".equals(path);
        // Another page in the browser neither knows the secret nor can read it
        if (!here.equalsIgnoreCase(host) || (answer && !secret.equals(given))) {
            writeHttpResponse(out, "403 Forbidden", "text/plain", "Not allowed".getBytes(StandardCharsets.UTF_8));
        } else if ("GET".equals(method) && ("/".equals(path) || path.startsWith("/?"))) {
            writeHttpResponse(out, "200 OK", "text/html; charset=utf-8", html.getBytes(StandardCharsets.UTF_8));
        } else if (answer) {
            String bodyStr = new String(bodyStream.toByteArray(), StandardCharsets.UTF_8);
            JSONObject obj = new JSONObject(bodyStr);
            JSObject result = new JSObject();
            if (!obj.isNull("idToken")) result.put("idToken", obj.optString("idToken"));
            if (!obj.isNull("accessToken")) result.put("accessToken", obj.optString("accessToken"));
            if (!obj.isNull("email")) result.put("email", obj.optString("email"));
            if (done.compareAndSet(false, true)) {
                getContext().getSharedPreferences("fennec_sign_in", Context.MODE_PRIVATE).edit().clear().apply();
                if (pendingGoogleAuthCall == call) {
                    pendingGoogleAuthCall = null;
                    call.resolve(result);
                }
            }
            writeHttpResponse(out, "200 OK", "application/json", "{\"ok\":true}".getBytes(StandardCharsets.UTF_8));
            Thread.sleep(120);
        } else {
            writeHttpResponse(out, "404 Not Found", "text/plain", "Not found".getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void writeHttpResponse(OutputStream out, String status, String contentType, byte[] body) throws Exception {
        String header = "HTTP/1.1 " + status + "\r\n"
            + "Content-Type: " + contentType + "\r\n"
            + "Content-Length: " + body.length + "\r\n"
            + "Cache-Control: no-store\r\n"
            + "X-Frame-Options: DENY\r\n"
            + "Referrer-Policy: no-referrer\r\n"
            + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static String escapeHtml(String s) {
        return s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&#39;");
    }

    private static String buildGoogleAuthHtml(String safeConfigJson, String escapedProject, String secret) {
        return "<!doctype html><html lang='en'><head><meta charset='utf-8'/>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1'/>"
            + "<title>Fennec · Sign in with Google</title>"
            + "<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0D0C0B;color:#F3EDE2;font-family:-apple-system,BlinkMacSystemFont,Roboto,sans-serif;padding:24px;}"
            + ".card{max-width:410px;width:100%;background:#151412;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:28px;}"
            + ".badge{font-family:monospace;font-size:11px;letter-spacing:.14em;color:#D99B52;margin-bottom:10px;}"
            + "h1{margin:0 0 8px;font-size:22px;}p{margin:0 0 18px;font-size:14px;line-height:1.5;color:#B5AEA3;}"
            + ".btn{display:block;width:100%;border:0;border-radius:10px;padding:13px 16px;font-size:15px;font-weight:600;cursor:pointer;background:#D99B52;color:#0D0C0B;text-align:center;text-decoration:none;box-sizing:border-box;}"
            + ".alt{margin-top:10px;width:100%;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:10px 14px;font-size:13px;background:transparent;color:#C8C2B8;cursor:pointer;}"
            + ".st{margin-top:16px;font-family:monospace;font-size:12px;color:#D99B52;word-break:break-word;}.ok{color:#79B487;}</style></head><body>"
            + "<div class='card'><div class='badge'>FENNEC · FIREBASE SYNC</div>"
            + "<h1>Sign in with Google</h1>"
            + "<p>Sign in once on Chrome to sync recordings between your phone and laptop in project <strong>" + escapedProject + "</strong>.</p>"
            + "<button id='gbtn' class='btn'>Continue with Google</button>"
            + "<button id='rbtn' class='alt' style='display:none'>Try redirect sign-in</button>"
            + "<a id='ret' class='btn' href='fennec://auth-return' style='display:none;margin-top:12px;'>Return to Fennec →</a>"
            + "<div id='st' class='st'></div></div>"
            + "<script src='https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js'></script>"
            + "<script src='https://www.gstatic.com/firebasejs/11.10.0/firebase-auth-compat.js'></script>"
            + "<script>const cfg=" + safeConfigJson + ";"
            + "const st=document.getElementById('st'),g=document.getElementById('gbtn'),r=document.getElementById('rbtn'),ret=document.getElementById('ret');"
            + "firebase.initializeApp(cfg);const auth=firebase.auth();const prov=new firebase.auth.GoogleAuthProvider();prov.setCustomParameters({prompt:'select_account'});"
            + "async function done(res){const c=(res&&res.credential)||(firebase.auth.GoogleAuthProvider.credentialFromResult&&firebase.auth.GoogleAuthProvider.credentialFromResult(res))||null;"
            + "const p={idToken:(c&&c.idToken)||null,accessToken:(c&&c.accessToken)||null,email:(res&&res.user&&res.user.email)||null};"
            + "if(!p.idToken&&!p.accessToken)throw new Error('No Google token returned.');"
            // The sign-in itself is only put in the link if Fennec was closed meanwhile, and only Fennec can open it
            + "const q=new URLSearchParams({secret:'" + secret + "'});if(p.idToken)q.set('idToken',p.idToken);if(p.accessToken)q.set('accessToken',p.accessToken);if(p.email)q.set('email',p.email);"
            + "const link=x=>'intent://auth-return'+x+'#Intent;scheme=fennec;package=com.voicelog.mobile;end';let deep=link('?'+q.toString());"
            + "try{const a=await fetch('/complete',{method:'POST',headers:{'Content-Type':'application/json','X-Fennec-Secret':'" + secret + "'},body:JSON.stringify(p)});if(a.ok)deep=link('');}catch(_){}"
            + "st.className='st ok';st.textContent='✓ Signed in as '+(p.email||'Google account')+'. Returning to Fennec…';"
            + "g.style.display='none';r.style.display='none';ret.href=deep;ret.style.display='block';"
            + "setTimeout(()=>{window.location.href=deep;},200);}"
            + "auth.getRedirectResult().then(res=>{if(res&&res.user)done(res).catch(e=>{st.textContent=e.message;});}).catch(()=>{});"
            + "g.addEventListener('click',()=>{g.disabled=true;st.textContent='Opening Google…';auth.signInWithPopup(prov).then(done).catch(e=>{g.disabled=false;r.style.display='block';st.textContent=(e&&e.message)||String(e);});});"
            + "r.addEventListener('click',()=>{st.textContent='Redirecting…';auth.signInWithRedirect(prov);});"
            + "</script></body></html>";
    }

    @Override
    public void onAudioLevels(double meLevel) {
        JSObject payload = new JSObject();
        payload.put("me", meLevel);
        payload.put("others", 0.0);
        notifyListeners("audioLevels", payload);
    }

    @Override
    public void onChunkReady() {
        notifyListeners("chunkReady", new JSObject());
    }

    @Override
    public void onLivePcmFrame(String speaker, String pcm16Base64, double offsetSec, double durationSec) {
        JSObject payload = new JSObject();
        payload.put("speaker", speaker);
        payload.put("pcm16Base64", pcm16Base64);
        payload.put("offsetSec", offsetSec);
        payload.put("durationSec", durationSec);
        notifyListeners("livePcmFrame", payload);
    }

    @Override
    public void onDeviceChanged(String activeInputName, boolean isBluetooth, int channelCount, String routingMode) {
        JSObject payload = new JSObject();
        payload.put("activeInputName", activeInputName);
        payload.put("isBluetoothConnected", isBluetooth);
        payload.put("channelCount", channelCount);
        payload.put("routingMode", routingMode);
        notifyListeners("audioDeviceChanged", payload);
    }

    @Override
    public void onRecordingStopped(String sessionId) {
        JSObject payload = new JSObject();
        payload.put("sessionId", sessionId);
        notifyListeners("recordingStopped", payload);
    }

    @Override
    public void onMicProblem(String problem) {
        JSObject payload = new JSObject();
        payload.put("problem", problem);
        notifyListeners("micProblem", payload);
    }

    @Override
    public void onNativeChunkProcessed(String sessionId, String chunkId, boolean cloudUploaded, int remaining) {
        JSObject payload = new JSObject();
        payload.put("sessionId", sessionId);
        payload.put("chunkId", chunkId);
        payload.put("cloudUploaded", cloudUploaded);
        payload.put("remaining", remaining);
        notifyListeners("nativeChunkProcessed", payload);
    }
}
