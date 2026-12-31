package com.voicelog.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Dedicated Android `dataSync` ForegroundService that finishes transcribing and uploading
 * all queued audio chunks to Cloud Firestore EVEN WHEN the phone screen is turned off,
 * the app is backgrounded, or right after the phone reboots!
 *
 * Uses 2 parallel Gemini API keys at a time and shuts itself down cleanly as soon as 0 chunks remain.
 */
public class VoiceLogSyncService extends Service {
    public static final String ACTION_DRAIN = "com.voicelog.mobile.ACTION_DRAIN_CLOUD";
    private static final String CHANNEL_ID = "fennec_bg_sync";
    private static final int NOTIFICATION_ID = 4202;

    public interface SyncEventListener {
        void onNativeChunkProcessed(String sessionId, String chunkId, boolean cloudUploaded, int remaining);
    }

    private static volatile SyncEventListener syncListener;
    private static volatile boolean serviceActive = false;

    public static void setSyncListener(SyncEventListener l) {
        syncListener = l;
    }

    public static boolean isActive() {
        return serviceActive;
    }

    public static void enqueueDrain(Context context) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        if (!VoiceLogBackgroundProcessor.hasConfiguredApiKeys(appCtx)) return;
        try {
            Intent intent = new Intent(appCtx, VoiceLogSyncService.class);
            intent.setAction(ACTION_DRAIN);
            ContextCompat.startForegroundService(appCtx, intent);
        } catch (Exception ignored) {
            // Fallback to direct background thread if OS restricts background FGS start right after boot
            Executors.newSingleThreadExecutor().submit(() -> {
                VoiceLogQueueDb db = VoiceLogQueueDb.get(appCtx);
                VoiceLogBackgroundProcessor.drainAllPending(appCtx, db, null);
            });
        }
    }

    private final ExecutorService runner = Executors.newSingleThreadExecutor();
    private final AtomicBoolean workScheduled = new AtomicBoolean(false);
    private VoiceLogQueueDb queueDb;
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override
    public void onCreate() {
        super.onCreate();
        queueDb = VoiceLogQueueDb.get(this);
        connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        serviceActive = true;
        int initialCount = Math.max(1, queueDb.countPending());
        Notification notif = buildNotification(
            "Finishing " + initialCount + " recording " + (initialCount == 1 ? "part" : "parts") + " & saving to cloud…"
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notif);
        }
        acquireWakeLock();
        scheduleDrainPass();
        return START_NOT_STICKY;
    }

    private void scheduleDrainPass() {
        if (!workScheduled.compareAndSet(false, true)) return;
        runner.submit(() -> {
            try {
                queueDb.recoverInterruptedJournal();
                int pending = queueDb.countPending();
                if (pending <= 0 || !VoiceLogBackgroundProcessor.hasConfiguredApiKeys(this)) {
                    stopCleanly();
                    return;
                }
                if (!isNetworkOnline()) {
                    updateNotification("Waiting for internet — " + pending + " part(s) saved safely on device");
                    registerNetworkRetryWatcher();
                    return;
                }
                unregisterNetworkRetryWatcher();
                updateNotification("Finishing " + pending + " part(s) with 2 parallel keys…");

                VoiceLogBackgroundProcessor.drainAllPending(
                    this,
                    queueDb,
                    new VoiceLogBackgroundProcessor.ProgressCallback() {
                        @Override
                        public void onProgress(int remaining, int completedInPass) {
                            if (remaining > 0) {
                                updateNotification("Finishing " + remaining + " part(s) & syncing to cloud…");
                            } else {
                                updateNotification("All parts transcribed & saved to cloud");
                            }
                        }

                        @Override
                        public void onChunkProcessed(String sessionId, String chunkId, boolean cloudUploaded) {
                            int rem = queueDb.countPending();
                            SyncEventListener l = syncListener;
                            if (l != null) {
                                l.onNativeChunkProcessed(sessionId, chunkId, cloudUploaded, rem);
                            }
                        }
                    }
                );

                // If recording stopped and all chunks are drained, stop foreground sync service cleanly!
                int left = queueDb.countPending();
                if (left <= 0 && !VoiceLogRecordingService.isRunning()) {
                    stopCleanly();
                } else if (left > 0 && !isNetworkOnline()) {
                    updateNotification("Waiting for internet — " + left + " part(s) saved safely");
                    registerNetworkRetryWatcher();
                } else if (left <= 0) {
                    // Recording is still running; release sync service until next chunk arrives
                    stopCleanly();
                } else {
                    // Transient API error; release wake lock cleanly so battery is never held indefinitely
                    stopCleanly();
                }
            } finally {
                workScheduled.set(false);
            }
        });
    }

    private boolean isNetworkOnline() {
        if (connectivityManager == null) return true;
        try {
            Network net = connectivityManager.getActiveNetwork();
            if (net == null) return false;
            NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(net);
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) {
            return true;
        }
    }

    private synchronized void registerNetworkRetryWatcher() {
        if (connectivityManager == null || networkCallback != null) return;
        try {
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    queueDb.retryAllNow();
                    scheduleDrainPass();
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
        }
    }

    private synchronized void unregisterNetworkRetryWatcher() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
    }

    private void stopCleanly() {
        unregisterNetworkRetryWatcher();
        releaseWakeLock();
        serviceActive = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void acquireWakeLock() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Fennec:BackgroundSyncWakeLock");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire(15 * 60 * 1000L); // up to 15 min per background sync burst
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Fennec Background Sync",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("Finishes transcribing and syncing meetings to the cloud even when screen is off.");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent openPending = PendingIntent.getActivity(
            this, 0, openIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Fennec")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setContentIntent(openPending)
            .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification(text));
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        unregisterNetworkRetryWatcher();
        releaseWakeLock();
        serviceActive = false;
        runner.shutdownNow();
        super.onDestroy();
    }
}
