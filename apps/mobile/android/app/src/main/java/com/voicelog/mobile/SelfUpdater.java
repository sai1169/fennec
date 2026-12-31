package com.voicelog.mobile;

import android.app.ActivityManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.os.Build;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import org.json.JSONObject;

/**
 * Updates the app from Fennec's website. Android itself refuses anything that is not signed with the same
 * key as the installed app. From Android 12 on, updates install without asking once the user has allowed
 * Fennec to install apps.
 */
final class SelfUpdater {
    private static final String FEED = "https://fennec-beta-sync-1213.web.app/updates.json";
    private static final int NIGHTLY_JOB = 4301;

    static final class Update {
        final String version;
        final long code;
        final String url;
        final String sha256;

        Update(String version, long code, String url, String sha256) {
            this.version = version;
            this.code = code;
            this.url = url;
            this.sha256 = sha256;
        }
    }

    private SelfUpdater() {}

    /** The newer version on the website, or null. */
    static Update find(Context context) throws Exception {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        copy(open(FEED), body);
        return parse(body.toString("UTF-8"), installedCode(context));
    }

    static Update parse(String feed, long installed) throws Exception {
        JSONObject json = new JSONObject(feed);
        JSONObject android = json.optJSONObject("android");
        if (android == null || android.getLong("versionCode") <= installed) return null;
        String url = android.getString("url");
        if (!url.startsWith("https://")) throw new IOException("Unsafe download address");
        return new Update(json.getString("version"), android.getLong("versionCode"), url, android.getString("sha256"));
    }

    static long installedCode(Context context) throws Exception {
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
    }

    /** Downloads the update, or returns the copy that is already here. */
    static synchronized File download(Context context, Update update) throws Exception {
        File dir = new File(context.getCacheDir(), "updates");
        File zip = new File(dir, "Fennec-" + update.code + ".zip");
        File apk = new File(dir, "Fennec-" + update.code + ".apk");
        if (apk.exists()) return apk;
        File[] old = dir.listFiles();
        //noinspection ResultOfMethodCallIgnored
        if (old != null) for (File f : old) f.delete();
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        try (OutputStream out = new FileOutputStream(zip)) {
            copy(open(update.url), out);
        }
        try {
            if (!update.sha256.equalsIgnoreCase(sha256(zip))) {
                throw new IOException("The download was damaged. It will be tried again.");
            }
            unpackApk(zip, apk);
            return apk;
        } finally {
            //noinspection ResultOfMethodCallIgnored
            zip.delete();
        }
    }

    /** The finished .apk appears only once it is complete. */
    static void unpackApk(File zip, File apk) throws IOException {
        File part = new File(apk.getPath() + ".part");
        try (java.util.zip.ZipFile files = new java.util.zip.ZipFile(zip)) {
            for (java.util.zip.ZipEntry entry : java.util.Collections.list(files.entries())) {
                if (!entry.getName().endsWith(".apk")) continue;
                try (OutputStream out = new FileOutputStream(part)) {
                    copy(files.getInputStream(entry), out);
                }
                if (part.renameTo(apk)) return;
            }
        }
        throw new IOException("The update file is incomplete.");
    }

    /** Recording, or still turning speech into text. */
    static boolean isBusy() {
        return VoiceLogRecordingService.isRunning() || VoiceLogSyncService.isActive();
    }

    static boolean isOnScreen() {
        ActivityManager.RunningAppProcessInfo me = new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(me);
        return me.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND;
    }

    static boolean mayInstall(Context context) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.getPackageManager().canRequestPackageInstalls();
    }

    /** Android closes the app while it is being replaced. `userPresent` allows it to ask for confirmation. */
    static void install(Context context, File apk, boolean userPresent) throws IOException {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
            new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (OutputStream out = session.openWrite("fennec", 0, apk.length())) {
                copy(new FileInputStream(apk), out);
                session.fsync(out);
            }
            Intent result = new Intent(context, UpdateReceiver.class).putExtra(UpdateReceiver.USER_PRESENT, userPresent);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
            session.commit(PendingIntent.getBroadcast(context, id, result, flags).getIntentSender());
        } catch (IOException | RuntimeException e) {
            installer.abandonSession(id);
            throw e;
        }
    }

    /** Updates by itself while the phone is charging on Wi-Fi. */
    static void scheduleNightly(Context context) {
        JobScheduler jobs = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (jobs == null) return;
        for (JobInfo job : jobs.getAllPendingJobs()) if (job.getId() == NIGHTLY_JOB) return;
        jobs.schedule(new JobInfo.Builder(NIGHTLY_JOB, new ComponentName(context, UpdateJob.class))
            .setPeriodic(8 * 60 * 60 * 1000L)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
            .setRequiresCharging(true)
            .setPersisted(true)
            .build());
    }

    private static InputStream open(String address) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(address).openConnection();
        c.setConnectTimeout(15_000);
        c.setReadTimeout(30_000);
        c.setUseCaches(false);
        if (c.getResponseCode() != 200) throw new IOException("The update server answered " + c.getResponseCode());
        return c.getInputStream();
    }

    private static void copy(InputStream from, OutputStream to) throws IOException {
        try (InputStream in = from) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) to.write(buf, 0, n);
        }
    }

    static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) digest.update(buf, 0, n);
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : digest.digest()) hex.append(String.format("%02x", b));
        return hex.toString();
    }
}
