package com.voicelog.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;

/** Hears from Android how an update went, and shows Android's own question if it wants one answered. */
public class UpdateReceiver extends BroadcastReceiver {
    static final String USER_PRESENT = "userPresent";

    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status != PackageInstaller.STATUS_PENDING_USER_ACTION) return;
        @SuppressWarnings("deprecation")
        Intent ask = intent.getParcelableExtra(Intent.EXTRA_INTENT);
        if (intent.getBooleanExtra(USER_PRESENT, false) && ask != null) {
            context.startActivity(ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } else {
            int id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
            if (id != -1) context.getPackageManager().getPackageInstaller().abandonSession(id);
        }
    }
}
