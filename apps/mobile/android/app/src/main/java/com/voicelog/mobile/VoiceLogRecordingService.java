package com.voicelog.mobile;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.media.audiofx.AutomaticGainControl;
import android.media.audiofx.NoiseSuppressor;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Screen-off Android ForegroundService (`FOREGROUND_SERVICE_TYPE_MICROPHONE`) for Fennec.
 *
 * Features:
 * - Automatic Bluetooth SCO / BLE Audio headset routing + live hot-switching via AudioDeviceCallback
 * - Multi-mic IRL Room Mode (CHANNEL_IN_STEREO mixdown + AGC + NoiseSuppressor for table meetings)
 * - Ultra-efficient on-device RMS silence-skipping VAD so silent stretches consume ZERO API credits
 * - Pause-snapping 60s chunker backed by crash-safe SQLite offline WAV queue
 */
public class VoiceLogRecordingService extends Service {
    public static final String ACTION_START = "com.voicelog.mobile.ACTION_START";
    public static final String ACTION_STOP = "com.voicelog.mobile.ACTION_STOP";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_CHUNK_SEC = "chunkDurationSec";
    public static final String EXTRA_ROUTING_MODE = "routingMode";
    public static final String EXTRA_LIVE_STREAM = "liveStream";
    public static final String EXTRA_INITIAL_OFFSET_SEC = "initialOffsetSec";
    public static final String EXTRA_INITIAL_CHUNK_INDEX = "initialChunkIndex";

    private static final String CHANNEL_ID = "fennec_beta_recording";
    private static final int NOTIFICATION_ID = 4201;
    private static final int SAMPLE_RATE = 16000;
    private static final int FRAME_SAMPLES = 320; // 20 ms
    private static final double AGC_TARGET_RMS = 3400.0; // Crisp balanced loudness for near + far speakers
    private static final double AGC_MAX_GAIN = 7.5; // Up to +17.5 dB boost for far-field voices
    private static final int MIN_SPEECH_FRAMES = 10; // >= 200 ms speech required to save chunk
    private static final int PAUSE_SILENCE_FRAMES = 25; // 500 ms pause triggers clean boundary

    public interface ServiceEventListener {
        void onAudioLevels(double meLevel);
        void onChunkReady();
        void onLivePcmFrame(String speaker, String pcm16Base64, double offsetSec, double durationSec);
        void onDeviceChanged(String activeInputName, boolean isBluetooth, int channelCount, String routingMode);
        void onRecordingStopped(String sessionId);
        /** "busy" = the microphone cannot be opened, "muted" = Android gives us silence, "" = fine. */
        void onMicProblem(String problem);
    }

    private static volatile ServiceEventListener listener;
    private static volatile boolean serviceRunning = false;
    private static volatile String micProblem = "";
    private static volatile String activeSessionIdStatic = null;
    private static volatile boolean holdingCommunicationMode = false;

    public static boolean isHoldingCommunicationMode() { return holdingCommunicationMode; }
    private static volatile String activeInputName = "Phone Multi-Mic";
    private static volatile boolean bluetoothActive = false;
    private static volatile int activeChannelCount = 1;
    private static volatile String activeRoutingMode = "auto_bluetooth_and_room";

    public static void setListener(ServiceEventListener l) {
        listener = l;
    }

    private static volatile long lastLiveAckMs = 0L;

    public static void markLiveStreamAck() {
        lastLiveAckMs = System.currentTimeMillis();
    }

    public static boolean isRunning() { return serviceRunning; }
    public static String getActiveSessionId() { return activeSessionIdStatic; }
    public static String getActiveInputName() { return activeInputName; }
    public static boolean isBluetoothActive() { return bluetoothActive; }
    public static int getActiveChannelCount() { return activeChannelCount; }
    public static String getActiveRoutingMode() { return activeRoutingMode; }

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean reopenRequested = new AtomicBoolean(false);
    private final AtomicBoolean pausedForPhoneCall = new AtomicBoolean(false);
    private Thread captureThread;
    private PowerManager.WakeLock wakeLock;
    private AudioManager audioManager;
    private AudioDeviceCallback deviceCallback;
    private AudioManager.OnAudioFocusChangeListener focusListener;
    private VoiceLogQueueDb queueDb;

    private String currentSessionId = "";
    private int currentChunkDurationSec = 12;
    private String currentRoutingMode = "auto_bluetooth_and_room";
    private boolean currentLiveStream = false;
    private double currentInitialOffsetSec = 0.0;
    private int currentInitialChunkIndex = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        queueDb = VoiceLogQueueDb.get(this);
        createNotificationChannel();
        registerAudioDeviceWatcher();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopCaptureAndService();
            return START_NOT_STICKY;
        }
        if (ACTION_START.equals(action)) {
            currentSessionId = intent.getStringExtra(EXTRA_SESSION_ID);
            if (currentSessionId == null || currentSessionId.isEmpty()) {
                currentSessionId = "android-" + System.currentTimeMillis();
            }
            activeSessionIdStatic = currentSessionId;
            currentChunkDurationSec = Math.max(8, Math.min(300, intent.getIntExtra(EXTRA_CHUNK_SEC, 12)));
            String rm = intent.getStringExtra(EXTRA_ROUTING_MODE);
            currentRoutingMode = (rm != null && !rm.isEmpty()) ? rm : "auto_bluetooth_and_room";
            activeRoutingMode = currentRoutingMode;
            currentLiveStream = intent.getBooleanExtra(EXTRA_LIVE_STREAM, false);
            currentInitialOffsetSec = Math.max(0.0, intent.getDoubleExtra(EXTRA_INITIAL_OFFSET_SEC, 0.0));
            currentInitialChunkIndex = Math.max(0, intent.getIntExtra(EXTRA_INITIAL_CHUNK_INDEX, 0));
            if (currentLiveStream) {
                lastLiveAckMs = System.currentTimeMillis();
            }

            Notification notif = buildNotification("Initializing microphones…");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIFICATION_ID, notif);
            }

            acquireWakeLock();
            startCaptureLoop();
        }
        return START_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopCaptureLoop();
        unregisterAudioDeviceWatcher();
        clearBluetoothRouting();
        releaseWakeLock();
        super.onDestroy();
    }

    private void stopCaptureAndService() {
        String endedSession = currentSessionId;
        stopCaptureLoop();
        clearBluetoothRouting();
        releaseWakeLock();
        activeSessionIdStatic = null;
        // Hand any remaining buffered chunks immediately to the screen-off background cloud sync service!
        if (queueDb != null && queueDb.countPending() > 0) {
            VoiceLogSyncService.enqueueDrain(this);
        }
        ServiceEventListener l = listener;
        if (l != null && endedSession != null && !endedSession.isEmpty()) {
            l.onRecordingStopped(endedSession);
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void acquireWakeLock() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Fennec:RecordingWakeLock");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire(12 * 60 * 60 * 1000L); // up to 12 hours continuous
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private void registerAudioDeviceWatcher() {
        if (audioManager == null) return;
        deviceCallback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                if (running.get() && "auto_bluetooth_and_room".equals(currentRoutingMode)) {
                    for (AudioDeviceInfo dev : addedDevices) {
                        if (isBluetoothInput(dev)) {
                            reopenRequested.set(true);
                            break;
                        }
                    }
                }
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                if (running.get()) {
                    for (AudioDeviceInfo dev : removedDevices) {
                        if (isBluetoothInput(dev)) {
                            reopenRequested.set(true);
                            break;
                        }
                    }
                }
            }
        };
        audioManager.registerAudioDeviceCallback(deviceCallback, new Handler(Looper.getMainLooper()));
    }

    private void unregisterAudioDeviceWatcher() {
        if (audioManager != null && deviceCallback != null) {
            audioManager.unregisterAudioDeviceCallback(deviceCallback);
            deviceCallback = null;
        }
    }

    private static boolean isBluetoothInput(AudioDeviceInfo dev) {
        int type = dev.getType();
        if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) return true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
            return true;
        }
        return false;
    }

    /**
     * Routes to Bluetooth SCO / BLE headset if available and enabled in `auto_bluetooth_and_room` mode.
     * Returns true if Bluetooth mic routing was activated.
     */
    private boolean configureBluetoothRoutingIfPresent() {
        if (audioManager == null || !"auto_bluetooth_and_room".equals(currentRoutingMode)) {
            bluetoothActive = false;
            holdingCommunicationMode = false;
            return false;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
            AudioDeviceInfo bt = null;
            for (AudioDeviceInfo d : devices) {
                if (d.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                    bt = d;
                    break;
                }
                if (d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO && bt == null) {
                    bt = d;
                }
            }
            if (bt != null) {
                holdingCommunicationMode = true;
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                boolean ok = audioManager.setCommunicationDevice(bt);
                if (ok) {
                    CharSequence prod = bt.getProductName();
                    activeInputName = (prod != null && prod.length() > 0) ? (prod + " (Headset)") : "Bluetooth Headset";
                    bluetoothActive = true;
                    notifyDeviceStatus();
                    return true;
                }
                holdingCommunicationMode = false;
            }
        } else {
            AudioDeviceInfo[] inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS);
            for (AudioDeviceInfo d : inputs) {
                if (d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                    holdingCommunicationMode = true;
                    audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    audioManager.setBluetoothScoOn(true);
                    audioManager.startBluetoothSco();
                    activeInputName = "Bluetooth Headset";
                    bluetoothActive = true;
                    notifyDeviceStatus();
                    return true;
                }
            }
        }

        bluetoothActive = false;
        holdingCommunicationMode = false;
        return false;
    }

    private void clearBluetoothRouting() {
        if (audioManager == null) return;
        boolean wasHolding = holdingCommunicationMode;
        holdingCommunicationMode = false;
        if (!wasHolding) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice();
            } else {
                audioManager.stopBluetoothSco();
                audioManager.setBluetoothScoOn(false);
            }
            audioManager.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) {
        }
    }

    /** During calls Android may hand every other app pure silence instead of the microphone. */
    private static boolean isMutedByAndroid(AudioRecord recorder) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false;
        try {
            AudioRecordingConfiguration cfg = recorder.getActiveRecordingConfiguration();
            return cfg != null && cfg.isClientSilenced();
        } catch (Exception e) {
            return false;
        }
    }

    private void setMicProblem(String problem) {
        if (problem.equals(micProblem)) return;
        micProblem = problem;
        notifyDeviceStatus();
        ServiceEventListener l = listener;
        if (l != null) l.onMicProblem(problem);
    }

    private void notifyDeviceStatus() {
        String notifText = "muted".equals(micProblem)
            ? "Not hearing anything: another app or call is using the microphone"
            : "busy".equals(micProblem)
            ? "Microphone is busy in another app. Trying again…"
            : "call_speaker".equals(currentRoutingMode)
            ? "Recording call · Keep speakerphone on to hear both sides"
            : "Recording your meeting · Safe if screen locks";
        updateNotification(notifText);
        ServiceEventListener l = listener;
        if (l != null) {
            l.onDeviceChanged(activeInputName, bluetoothActive, activeChannelCount, activeRoutingMode);
        }
    }

    @SuppressLint("MissingPermission")
    private AudioRecord openBestAudioRecord(boolean usingBluetooth) {
        boolean isCallSpeakerMode = "call_speaker".equals(currentRoutingMode);
        int[] sources = usingBluetooth
            ? new int[]{MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC}
            : isCallSpeakerMode
                // For Phone, WhatsApp, Discord, Google Meet calls on speakerphone:
                // UNPROCESSED / MIC avoids OS echo-cancellation that would erase the remote caller!
                ? new int[]{
                    MediaRecorder.AudioSource.UNPROCESSED,
                    MediaRecorder.AudioSource.MIC,
                    MediaRecorder.AudioSource.VOICE_RECOGNITION
                }
                : new int[]{
                    MediaRecorder.AudioSource.UNPROCESSED,
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    MediaRecorder.AudioSource.MIC
                };

        // In IRL Room or Call Speakerphone mode, prefer STEREO to engage top + bottom phone microphones together!
        int[] channelConfigs = usingBluetooth
            ? new int[]{AudioFormat.CHANNEL_IN_MONO}
            : new int[]{AudioFormat.CHANNEL_IN_STEREO, AudioFormat.CHANNEL_IN_MONO};

        for (int chCfg : channelConfigs) {
            int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, chCfg, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuf <= 0) continue;
            int bufSize = Math.max(minBuf * 2, SAMPLE_RATE * 2 * (chCfg == AudioFormat.CHANNEL_IN_STEREO ? 2 : 1));
            for (int src : sources) {
                try {
                    AudioRecord rec = new AudioRecord.Builder()
                        .setAudioSource(src)
                        .setAudioFormat(
                            new AudioFormat.Builder()
                                .setSampleRate(SAMPLE_RATE)
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setChannelMask(chCfg)
                                .build()
                        )
                        .setBufferSizeInBytes(bufSize)
                        .build();
                    if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                        activeChannelCount = (chCfg == AudioFormat.CHANNEL_IN_STEREO) ? 2 : 1;
                        if (!usingBluetooth) {
                            activeInputName = isCallSpeakerMode
                                ? "Call Mode (Speakerphone)"
                                : (activeChannelCount == 2 ? "All Phone Mics" : "Phone Mic");
                        }
                        return rec;
                    }
                    rec.release();
                } catch (Exception ignored) {
                }
            }
        }
        return null;
    }

    private void startCaptureLoop() {
        stopCaptureLoop();
        running.set(true);
        serviceRunning = true;
        reopenRequested.set(false);
        pausedForPhoneCall.set(false);

        if (audioManager != null) {
            focusListener = focusChange -> {
                if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                    pausedForPhoneCall.set(true);
                } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                    pausedForPhoneCall.set(false);
                }
            };
        }

        captureThread = new Thread(() -> {
            final int targetSamples = currentChunkDurationSec * SAMPLE_RATE;
            final int minSnapSamples = Math.max(5, currentChunkDurationSec - 6) * SAMPLE_RATE;
            final int firstChunkSnapSamples = Math.min(4, currentChunkDurationSec) * SAMPLE_RATE;
            final int maxSamples = (currentChunkDurationSec + 6) * SAMPLE_RATE;
            final double baseOffsetSec = currentInitialOffsetSec;
            final int journalFlushIntervalSamples = 5 * SAMPLE_RATE; // Flush every 5s to disk for power-off safety
            final int preRollCapacity = 25 * FRAME_SAMPLES; // 500 ms pre-roll so word starts are never clipped
            // Pauses inside a part are kept, so every word stays at its true time. A part always ends
            // after 4 s of silence, and all but the first 900 ms of that is cut off when it is saved.
            final int keptTrailingSilenceFrames = 45;

            short[] preRollBuf = new short[preRollCapacity];
            int preRollLen = 0;

            final int liveFrameSamples = 3200; // 200ms @ 16kHz
            final short[] liveBuf = new short[liveFrameSamples + FRAME_SAMPLES];
            final byte[] liveBytes = new byte[liveFrameSamples * 2];
            int liveBufLen = 0;
            boolean liveInSpeech = false;
            int liveSilentFrames = 0;
            final int liveTrailLimit = 130; // 2.6s @ 20ms frames for clean server VAD finalization

            short[] chunkBuf = new short[maxSamples + FRAME_SAMPLES];
            int chunkLen = 0;
            int journalFlushedLen = 0;
            int speechFramesInChunk = 0;
            int consecutiveSilenceFrames = 0;
            long totalSamplesSeen = 0;
            long chunkStartSample = 0;
            long sessionStartMs = System.currentTimeMillis();
            int chunkIndex = currentInitialChunkIndex;
            int emittedInRun = 0;
            long lastLevelEmitMs = 0;
            queueDb.clearJournal();

            final short[] monoFrame = new short[FRAME_SAMPLES];
            final double[] hpFrame = new double[FRAME_SAMPLES];
            double hpPrevX = 0.0;
            double hpPrevY = 0.0;
            final SpeechDetector speechDetector = new SpeechDetector();
            double agcGain = 1.5;
            double smoothWeightL = 0.5;

            while (running.get()) {
                reopenRequested.set(false);
                // Reopening can take a while, so save what was heard before the break as its own part
                if (chunkLen > 0) {
                    if (speechFramesInChunk >= MIN_SPEECH_FRAMES && chunkLen >= SAMPLE_RATE / 2) {
                        persistChunk(
                            chunkIndex++,
                            sessionStartMs,
                            baseOffsetSec,
                            chunkStartSample,
                            totalSamplesSeen,
                            Arrays.copyOf(chunkBuf, chunkLen)
                        );
                        emittedInRun++;
                    }
                    queueDb.clearJournal();
                    chunkLen = 0;
                    journalFlushedLen = 0;
                    speechFramesInChunk = 0;
                    consecutiveSilenceFrames = 0;
                }
                clearBluetoothRouting();
                boolean usingBt = configureBluetoothRoutingIfPresent();
                AudioRecord recorder = openBestAudioRecord(usingBt);
                if (recorder == null) {
                    // Another app holds the microphone. Say so and keep trying: stopping quietly here
                    // would leave the app showing "Recording" while nothing is captured.
                    long waitStart = System.currentTimeMillis();
                    setMicProblem("busy");
                    try {
                        Thread.sleep(2000);
                    } catch (InterruptedException ignored) {
                    }
                    totalSamplesSeen += (System.currentTimeMillis() - waitStart) * SAMPLE_RATE / 1000;
                    continue;
                }

                AutomaticGainControl agc = null;
                NoiseSuppressor ns = null;
                boolean isCallMode = "call_speaker".equals(currentRoutingMode);
                try {
                    if (AutomaticGainControl.isAvailable()) {
                        agc = AutomaticGainControl.create(recorder.getAudioSessionId());
                        if (agc != null) agc.setEnabled(true);
                    }
                    // Keep NoiseSuppressor OFF in Call Speakerphone mode so remote speaker voices aren't suppressed
                    if (!isCallMode && NoiseSuppressor.isAvailable()) {
                        ns = NoiseSuppressor.create(recorder.getAudioSessionId());
                        if (ns != null) ns.setEnabled(true);
                    }
                } catch (Exception ignored) {
                }

                notifyDeviceStatus();
                try {
                    recorder.startRecording();
                } catch (IllegalStateException ignored) {
                    // The read below fails and reopens the microphone
                }

                // Primer flush for Bluetooth SCO/BLE handshake stability (avoids first-second garbage)
                if (usingBt) {
                    short[] primer = new short[FRAME_SAMPLES * activeChannelCount];
                    long primerEnd = System.currentTimeMillis() + 380L;
                    while (running.get() && !reopenRequested.get() && System.currentTimeMillis() < primerEnd) {
                        recorder.read(primer, 0, primer.length);
                    }
                }

                final int channels = activeChannelCount;
                final short[] rawFrame = new short[FRAME_SAMPLES * channels];

                int failedReads = 0;
                long failingSinceMs = 0;
                long lastMuteCheckMs = 0;
                while (running.get() && !reopenRequested.get()) {
                    int read = recorder.read(rawFrame, 0, rawFrame.length);
                    if (read < 0) {
                        // The microphone connection died. Reading again never recovers, so open it afresh.
                        if (failedReads++ == 0) failingSinceMs = System.currentTimeMillis();
                        try {
                            Thread.sleep(100);
                        } catch (InterruptedException ignored) {
                        }
                        if (failedReads >= 5) {
                            setMicProblem("busy");
                            totalSamplesSeen += (System.currentTimeMillis() - failingSinceMs) * SAMPLE_RATE / 1000;
                            break;
                        }
                        continue;
                    }
                    if (failedReads > 0 && read > 0) failedReads = 0;
                    long checkNow = System.currentTimeMillis();
                    if (checkNow - lastMuteCheckMs >= 1000) {
                        lastMuteCheckMs = checkNow;
                        setMicProblem(isMutedByAndroid(recorder) ? "muted" : "");
                    }
                    if (read == 0 || (!isCallMode && pausedForPhoneCall.get())) {
                        continue;
                    }

                    int monoCount = read / channels;
                    // 1. RMS-weighted top + bottom dual-mic combine (preserves far-field SNR without -6 dB dilution)
                    if (channels == 2) {
                        double sqL = 0.0;
                        double sqR = 0.0;
                        for (int i = 0; i < monoCount; i++) {
                            double l = rawFrame[i * 2];
                            double r = rawFrame[i * 2 + 1];
                            sqL += l * l;
                            sqR += r * r;
                        }
                        double targetWeightL = (sqL + 1e-3) / (sqL + sqR + 2e-3);
                        smoothWeightL = smoothWeightL * 0.7 + targetWeightL * 0.3;
                        double wR = 1.0 - smoothWeightL;
                        for (int i = 0; i < monoCount; i++) {
                            double mixed = rawFrame[i * 2] * smoothWeightL + rawFrame[i * 2 + 1] * wR;
                            // 2. 1st-order ~80 Hz high-pass filter removes table rumble & AC fan hum
                            double y = 0.969 * (hpPrevY + mixed - hpPrevX);
                            hpPrevX = mixed;
                            hpPrevY = y;
                            hpFrame[i] = y;
                        }
                    } else {
                        for (int i = 0; i < monoCount; i++) {
                            double x = rawFrame[i];
                            double y = 0.969 * (hpPrevY + x - hpPrevX);
                            hpPrevX = x;
                            hpPrevY = y;
                            hpFrame[i] = y;
                        }
                    }

                    double sumSq = 0.0;
                    for (int i = 0; i < monoCount; i++) {
                        sumSq += hpFrame[i] * hpFrame[i];
                    }
                    double rawRms = Math.sqrt(sumSq / Math.max(1, monoCount));

                    // 3. Skip silence, judged against this room's own background level
                    boolean isSpeech = speechDetector.isSpeech(rawRms);

                    // 4. Real-time soft-knee AGC (boosts far speakers up to +17.5 dB, never clips close speakers)
                    if (isSpeech) {
                        double desiredGain = Math.max(1.0, Math.min(AGC_MAX_GAIN, AGC_TARGET_RMS / Math.max(rawRms, 65.0)));
                        double alpha = desiredGain < agcGain ? 0.55 : 0.14; // Fast attack on loud close voice, smooth lift on far voice
                        agcGain = agcGain + (desiredGain - agcGain) * alpha;
                    } else {
                        // Gently relax gain during silence so background room hiss is never pumped up
                        agcGain = Math.max(1.0, agcGain * 0.985);
                    }

                    for (int i = 0; i < monoCount; i++) {
                        double boosted = hpFrame[i] * agcGain;
                        // Soft-knee limiter above +/-26000 prevents harsh digital clipping on close speakers
                        if (boosted > 26000.0) {
                            boosted = 26000.0 + (boosted - 26000.0) / (1.0 + (boosted - 26000.0) / 6000.0);
                        } else if (boosted < -26000.0) {
                            boosted = -26000.0 + (boosted + 26000.0) / (1.0 + (-boosted - 26000.0) / 6000.0);
                        }
                        monoFrame[i] = (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, Math.round(boosted)));
                    }

                    double rms = rawRms * agcGain;

                    long now = System.currentTimeMillis();
                    if (now - lastLevelEmitMs >= 100) {
                        lastLevelEmitMs = now;
                        ServiceEventListener l = listener;
                        if (l != null) {
                            double normLevel = Math.min(1.0, (rms / 32768.0) * 10.0);
                            l.onAudioLevels(normLevel);
                        }
                    }

                    // Standalone Live Stream mode (zero duplication with chunk queue while JS WebView is awake;
                    // automatically hands back to offline chunk queue + 5s journal if phone screen locks/sleeps!)
                    boolean liveActiveNow = currentLiveStream && (now - lastLiveAckMs) < 8_000L;
                    if (liveActiveNow) {
                        // If we woke up from screen-off offline fallback, commit any accumulated offline speech first
                        if (speechFramesInChunk >= MIN_SPEECH_FRAMES && chunkLen >= SAMPLE_RATE / 2) {
                            persistChunk(
                                chunkIndex++,
                                sessionStartMs,
                                baseOffsetSec,
                                chunkStartSample,
                                totalSamplesSeen,
                                Arrays.copyOf(chunkBuf, chunkLen)
                            );
                            emittedInRun++;
                            queueDb.clearJournal();
                            chunkLen = 0;
                            journalFlushedLen = 0;
                            speechFramesInChunk = 0;
                            consecutiveSilenceFrames = 0;
                        }

                        if (!liveInSpeech && !isSpeech) {
                            if (monoCount >= preRollCapacity) {
                                System.arraycopy(monoFrame, monoCount - preRollCapacity, preRollBuf, 0, preRollCapacity);
                                preRollLen = preRollCapacity;
                            } else {
                                int overflow = (preRollLen + monoCount) - preRollCapacity;
                                if (overflow > 0) {
                                    System.arraycopy(preRollBuf, overflow, preRollBuf, 0, preRollLen - overflow);
                                    preRollLen -= overflow;
                                }
                                System.arraycopy(monoFrame, 0, preRollBuf, preRollLen, monoCount);
                                preRollLen += monoCount;
                            }
                            totalSamplesSeen += monoCount;
                            continue;
                        }

                        if (!liveInSpeech && isSpeech) {
                            liveInSpeech = true;
                            liveSilentFrames = 0;
                            if (preRollLen > 0) {
                                int copyPre = Math.min(preRollLen, liveBuf.length - liveBufLen);
                                System.arraycopy(preRollBuf, preRollLen - copyPre, liveBuf, liveBufLen, copyPre);
                                liveBufLen += copyPre;
                                preRollLen = 0;
                            }
                        } else if (isSpeech) {
                            liveSilentFrames = 0;
                        } else {
                            liveSilentFrames++;
                        }

                        int copyMono = Math.min(monoCount, liveBuf.length - liveBufLen);
                        System.arraycopy(monoFrame, 0, liveBuf, liveBufLen, copyMono);
                        liveBufLen += copyMono;
                        totalSamplesSeen += monoCount;

                        if (liveBufLen >= liveFrameSamples) {
                            for (int i = 0; i < liveFrameSamples; i++) {
                                short s = liveBuf[i];
                                liveBytes[i * 2] = (byte) (s & 0xff);
                                liveBytes[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
                            }
                            String b64 = Base64.encodeToString(liveBytes, Base64.NO_WRAP);
                            double offsetSec = baseOffsetSec + Math.max(0.0, (double) (totalSamplesSeen - liveFrameSamples) / SAMPLE_RATE);
                            ServiceEventListener l = listener;
                            if (l != null) {
                                l.onLivePcmFrame(bluetoothActive ? "me" : "mixed", b64, offsetSec, 0.2);
                            }
                            int rem = liveBufLen - liveFrameSamples;
                            if (rem > 0) {
                                System.arraycopy(liveBuf, liveFrameSamples, liveBuf, 0, rem);
                            }
                            liveBufLen = rem;
                        }

                        if (liveSilentFrames >= liveTrailLimit) {
                            liveInSpeech = false;
                            liveSilentFrames = 0;
                            liveBufLen = 0;
                        }
                        continue;
                    }

                    if (speechFramesInChunk == 0 && !isSpeech) {
                        // Pure leading silence: keep only a rolling 500ms pre-roll and skip writing silence!
                        if (monoCount >= preRollCapacity) {
                            System.arraycopy(monoFrame, monoCount - preRollCapacity, preRollBuf, 0, preRollCapacity);
                            preRollLen = preRollCapacity;
                        } else {
                            int overflow = (preRollLen + monoCount) - preRollCapacity;
                            if (overflow > 0) {
                                System.arraycopy(preRollBuf, overflow, preRollBuf, 0, preRollLen - overflow);
                                preRollLen -= overflow;
                            }
                            System.arraycopy(monoFrame, 0, preRollBuf, preRollLen, monoCount);
                            preRollLen += monoCount;
                        }
                        totalSamplesSeen += monoCount;
                        continue;
                    }

                    if (speechFramesInChunk == 0 && isSpeech) {
                        // Speech onset: seed chunk with 500ms pre-roll so first syllable is intact
                        chunkStartSample = Math.max(0, totalSamplesSeen - preRollLen);
                        if (preRollLen > 0) {
                            System.arraycopy(preRollBuf, 0, chunkBuf, 0, preRollLen);
                            chunkLen = preRollLen;
                            preRollLen = 0;
                        }
                    }

                    if (isSpeech) {
                        speechFramesInChunk++;
                        consecutiveSilenceFrames = 0;
                        int copyLen = Math.min(monoCount, chunkBuf.length - chunkLen);
                        System.arraycopy(monoFrame, 0, chunkBuf, chunkLen, copyLen);
                        chunkLen += copyLen;
                    } else {
                        consecutiveSilenceFrames++;
                        int copyLen = Math.min(monoCount, chunkBuf.length - chunkLen);
                        System.arraycopy(monoFrame, 0, chunkBuf, chunkLen, copyLen);
                        chunkLen += copyLen;
                    }
                    totalSamplesSeen += monoCount;

                    // Rolling 5s power-off journal flush so sudden battery death loses <5s of speech
                    if (speechFramesInChunk >= MIN_SPEECH_FRAMES && (chunkLen - journalFlushedLen) >= journalFlushIntervalSamples) {
                        double jStartSec = baseOffsetSec + ((double) chunkStartSample / SAMPLE_RATE);
                        long jRecAt = sessionStartMs + (long) (((double) chunkStartSample / SAMPLE_RATE) * 1000.0);
                        queueDb.appendJournalPcm(
                            currentSessionId,
                            chunkIndex,
                            bluetoothActive ? "me" : "mixed",
                            jRecAt,
                            jStartSec,
                            chunkBuf,
                            journalFlushedLen,
                            chunkLen - journalFlushedLen
                        );
                        journalFlushedLen = chunkLen;
                    }

                    // Only the very first part is short, so text shows up soon after pressing Record
                    int activeMinSnap = emittedInRun == 0 ? firstChunkSnapSamples : minSnapSamples;
                    boolean snapAtPause = chunkLen >= activeMinSnap && consecutiveSilenceFrames >= PAUSE_SILENCE_FRAMES;
                    boolean hitTargetQuiet = chunkLen >= targetSamples && consecutiveSilenceFrames >= 8;
                    boolean longSilenceFlush = speechFramesInChunk >= MIN_SPEECH_FRAMES
                        // Very short chunks hold too little of each voice to tell speakers apart and
                        // waste free requests, so wait for 10 s of audio or 4 s of silence.
                        && ((chunkLen >= Math.min(10 * SAMPLE_RATE, targetSamples / 2) && consecutiveSilenceFrames >= 75)
                            || consecutiveSilenceFrames >= 200);
                    boolean hitHardMax = chunkLen >= maxSamples;

                    if (snapAtPause || hitTargetQuiet || longSilenceFlush || hitHardMax) {
                        if (consecutiveSilenceFrames > keptTrailingSilenceFrames) {
                            chunkLen = Math.max(0, chunkLen - (consecutiveSilenceFrames - keptTrailingSilenceFrames) * FRAME_SAMPLES);
                        }
                        if (speechFramesInChunk >= MIN_SPEECH_FRAMES && chunkLen >= SAMPLE_RATE / 2) {
                            persistChunk(
                                chunkIndex++,
                                sessionStartMs,
                                baseOffsetSec,
                                chunkStartSample,
                                totalSamplesSeen,
                                Arrays.copyOf(chunkBuf, chunkLen)
                            );
                            emittedInRun++;
                        }
                        queueDb.clearJournal();
                        chunkLen = 0;
                        journalFlushedLen = 0;
                        speechFramesInChunk = 0;
                        consecutiveSilenceFrames = 0;
                        preRollLen = 0;
                    }
                }

                try {
                    recorder.stop();
                    recorder.release();
                } catch (Exception ignored) {
                }
                if (agc != null) agc.release();
                if (ns != null) ns.release();
            }

            // Flush final speech tail on Stop
            if (speechFramesInChunk >= 8 && chunkLen >= SAMPLE_RATE / 2) {
                persistChunk(
                    chunkIndex,
                    sessionStartMs,
                    baseOffsetSec,
                    chunkStartSample,
                    totalSamplesSeen,
                    Arrays.copyOf(chunkBuf, chunkLen)
                );
            }
            queueDb.clearJournal();

            serviceRunning = false;
            activeSessionIdStatic = null;
            micProblem = "";
            ServiceEventListener l = listener;
            if (l != null) {
                l.onAudioLevels(0.0);
                l.onMicProblem("");
            }
        }, "fennec-android-audio");

        captureThread.start();
    }

    private void persistChunk(
        int chunkIndex,
        long sessionStartMs,
        double baseOffsetSec,
        long startSample,
        long endSample,
        short[] samples
    ) {
        double relStartSec = (double) startSample / SAMPLE_RATE;
        double startSec = baseOffsetSec + relStartSec;
        // Lock endSec to the EXACT encoded audio duration (`samples.length / 16000`) so silence stripping
        // inside chunkBuf NEVER causes audio-playback vs transcript playhead drift!
        double actualAudioDurSec = Math.max(0.5, (double) samples.length / SAMPLE_RATE);
        double endSec = startSec + actualAudioDurSec;
        long recordedAt = sessionStartMs + (long) (relStartSec * 1000.0);
        String id = currentSessionId + "-and-" + chunkIndex + "-" + System.currentTimeMillis();
        try {
            queueDb.enqueueWav16kMono(
                id,
                currentSessionId,
                chunkIndex,
                bluetoothActive ? "me" : "mixed",
                recordedAt,
                startSec,
                endSec,
                samples
            );
            // Immediately trigger native 2-parallel-key background transcription & cloud upload (works screen-off!)
            VoiceLogSyncService.enqueueDrain(this);
            ServiceEventListener l = listener;
            if (l != null) l.onChunkReady();
        } catch (Exception ignored) {
        }
    }

    private void stopCaptureLoop() {
        running.set(false);
        if (captureThread != null) {
            try {
                captureThread.join(2500);
            } catch (InterruptedException ignored) {
            }
            captureThread = null;
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Fennec Recording",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("Keeps continuous meeting and lifelog recording active with screen locked.");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent openPending = PendingIntent.getActivity(
            this, 0, openIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Intent stopIntent = new Intent(this, VoiceLogRecordingService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
            this, 1, stopIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Fennec")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setContentIntent(openPending)
            .addAction(android.R.drawable.ic_media_pause, "Stop", stopPending)
            .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(text));
        }
    }
}
