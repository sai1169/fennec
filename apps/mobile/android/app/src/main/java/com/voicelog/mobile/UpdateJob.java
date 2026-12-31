package com.voicelog.mobile;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Runs now and then while the phone charges on Wi-Fi. Never interrupts a recording or an open app. */
public class UpdateJob extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            try {
                if (SelfUpdater.mayInstall(this)) {
                    SelfUpdater.Update update = SelfUpdater.find(this);
                    if (update != null) {
                        java.io.File apk = SelfUpdater.download(this, update);
                        if (!SelfUpdater.isBusy() && !SelfUpdater.isOnScreen()) SelfUpdater.install(this, apk, false);
                    }
                }
            } catch (Exception ignored) {
                // Tried again next time
            }
            jobFinished(params, false);
        }, "fennec-update").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
