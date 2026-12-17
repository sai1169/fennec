package com.voicelog.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Handles power-off / shutdown flushing and silent post-boot background completion:
 * - On ACTION_SHUTDOWN / QUICKBOOT_POWEROFF: triggers an immediate flush of any live recording buffer.
 * - On BOOT_COMPLETED / MY_PACKAGE_REPLACED: recovers any interrupted 5-second PCM journal and
 *   kicks off VoiceLogSyncService silently in the background so remaining audio finishes transcribing
 *   and uploads straight to the cloud without waiting for the user to reopen Fennec.
 */
public class VoiceLogBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SHUTDOWN.equals(action)
            || "android.intent.action.QUICKBOOT_POWEROFF".equals(action)) {
            if (VoiceLogRecordingService.isRunning()) {
                try {
                    Intent stopIntent = new Intent(context, VoiceLogRecordingService.class);
                    stopIntent.setAction(VoiceLogRecordingService.ACTION_STOP);
                    context.startService(stopIntent);
                } catch (Exception ignored) {
                }
            }
            return;
        }

        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
            || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            VoiceLogQueueDb db = new VoiceLogQueueDb(context);
            db.recoverInterruptedJournal();
            if (db.countPending() > 0 && VoiceLogBackgroundProcessor.hasConfiguredApiKeys(context)) {
                VoiceLogSyncService.enqueueDrain(context);
            }
        }
    }
}
