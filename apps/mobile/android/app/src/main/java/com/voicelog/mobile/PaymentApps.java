package com.voicelog.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Payment apps refuse to pay while another app may read the screen or type into it, which is what voice
 * typing needs. That is a good protection, so voice typing really switches off for them.
 */
final class PaymentApps {
    /** Where the UPI PIN is typed. Every UPI app shows this same screen, made by NPCI. */
    private static final String PIN_SCREEN = "org.npci.upi.security.";
    /** Chat apps that can also pay. There only the PIN screen counts, or voice typing would never be on. */
    private static final Set<String> CHATS = new HashSet<>(Arrays.asList("com.whatsapp", "com.whatsapp.w4b"));

    private PaymentApps() {}

    /** Every installed app that says it can make a UPI payment: Google Pay, PhonePe, Paytm, BHIM and so on. */
    static Set<String> installed(Context context) {
        Intent pay = new Intent(Intent.ACTION_VIEW, Uri.parse("upi://pay"));
        Set<String> apps = new HashSet<>();
        for (ResolveInfo app : context.getPackageManager().queryIntentActivities(pay, 0)) {
            apps.add(app.activityInfo.packageName);
        }
        return apps;
    }

    static boolean isPaying(Set<String> paymentApps, CharSequence app, CharSequence screen) {
        if (screen != null && screen.toString().startsWith(PIN_SCREEN)) return true;
        return app != null && paymentApps.contains(app.toString()) && !CHATS.contains(app.toString());
    }
}
