package com.voicelog.mobile;

import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.Window;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(VoiceLogAudioPlugin.class);
        super.onCreate(savedInstanceState);
        VoiceLogAudioPlugin.handleAuthReturnIntent(this, getIntent());

        Window window = getWindow();
        int obsidian = Color.parseColor("#0D0C0B");
        window.getDecorView().setBackgroundColor(obsidian);
        window.setStatusBarColor(obsidian);
        window.setNavigationBarColor(obsidian);

        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(window, window.getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }

        // Handle Android 15 edge-to-edge system bars cleanly so top header & bottom dock never clip
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(obsidian);
            ViewCompat.setOnApplyWindowInsetsListener(content, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        VoiceLogAudioPlugin.handleAuthReturnIntent(this, intent);
    }
}
