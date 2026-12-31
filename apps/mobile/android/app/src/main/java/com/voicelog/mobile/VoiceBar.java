package com.voicelog.mobile;

import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * What floats above the keyboard: a small microphone button, which becomes a bar while listening.
 * Tap it to talk hands-free, hold it to talk until you let go, drag it to move it.
 */
@SuppressLint("ViewConstructor")
final class VoiceBar extends FrameLayout {
    interface Actions {
        /** `held`: finish as soon as the finger is lifted. */
        void onStart(boolean held);

        void onFinish();

        void onCancel();

        void onMessageTapped();
    }

    private enum Look { HIDDEN, BUTTON, LISTENING, WORKING, MESSAGE }

    private static final int DARK = 0xF21A1917;
    private static final int LINE = 0x33FFFFFF;
    private static final int LIGHT = 0xFFF2EFE9;
    private static final int ACCENT = 0xFFD9A05B;
    private static final int HOLD_MS = 260;

    private final Actions actions;
    private final WindowManager windows;
    private final SharedPreferences saved;
    private final WindowManager.LayoutParams at;
    private final ImageView button;
    private final LinearLayout bar;
    private final View cancel;
    private final View finish;
    private final Wave wave;
    private final TextView text;
    private final FrameLayout enginePlace;

    private Look look = Look.HIDDEN;
    private boolean attached;
    private int screenWidth;
    private int screenHeight;
    /** Top edge of the keyboard or of the text box on it, or the bottom of the screen without one. */
    private int floor;
    /** Where the button was dragged to: side of the screen and height above the keyboard. */
    private boolean onLeft;
    private int lift;

    @SuppressLint("ClickableViewAccessibility")
    VoiceBar(Context context, Actions actions) {
        super(context);
        this.actions = actions;
        windows = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        saved = context.getSharedPreferences("fennec_voice_bar", Context.MODE_PRIVATE);
        onLeft = saved.getBoolean("left", false);
        lift = saved.getInt("lift", dp(12));

        at = new WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            // Never takes the keyboard away from the app that is being typed in
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT);
        at.gravity = Gravity.TOP | Gravity.LEFT;
        at.setTitle("Fennec voice typing");

        enginePlace = new FrameLayout(context);
        enginePlace.setAlpha(0.01f);
        enginePlace.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        addView(enginePlace, new LayoutParams(1, 1));

        button = icon(R.drawable.ic_voice_mic, round(DARK, LINE), LIGHT, "Talk instead of typing", 11);
        addView(button, new LayoutParams(dp(46), dp(46)));
        button.setOnTouchListener(new ButtonTouch());
        // For people who use the screen by voice or with a switch, where there is no touch
        button.setOnClickListener(v -> actions.onStart(false));

        bar = new LinearLayout(context);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(7), dp(7), dp(7), dp(7));
        bar.setBackground(round(DARK, LINE));
        cancel = icon(R.drawable.ic_voice_cancel, round(0x24FFFFFF, 0), LIGHT, "Cancel", 8);
        cancel.setOnClickListener(v -> actions.onCancel());
        wave = new Wave(context);
        text = new TextView(context);
        text.setTextColor(LIGHT);
        text.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 14.5f);
        text.setSingleLine(true);
        text.setOnClickListener(v -> {
            if (look == Look.MESSAGE) actions.onMessageTapped();
        });
        finish = icon(R.drawable.ic_voice_done, round(ACCENT, 0), 0xFF14110D, "Finish and write", 8);
        finish.setOnClickListener(v -> actions.onFinish());
        bar.addView(cancel, new LinearLayout.LayoutParams(dp(38), dp(38)));
        LinearLayout.LayoutParams w = new LinearLayout.LayoutParams(dp(58), dp(28));
        w.setMargins(dp(12), 0, dp(12), 0);
        bar.addView(wave, w);
        bar.addView(text, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        bar.addView(finish, new LinearLayout.LayoutParams(dp(38), dp(38)));
        addView(bar, new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(52)));
        addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (r - l != or - ol) post(this::move);
        });
        apply();
    }

    void holdEngine(View engine) {
        enginePlace.removeAllViews();
        if (engine == null) return;
        if (engine.getParent() instanceof ViewGroup) ((ViewGroup) engine.getParent()).removeView(engine);
        enginePlace.addView(engine, new LayoutParams(1, 1));
    }

    void setPlace(int width, int height, int keyboardTop) {
        if (screenWidth == width && screenHeight == height && floor == keyboardTop) return;
        screenWidth = width;
        screenHeight = height;
        floor = keyboardTop;
        move();
    }

    void hide() {
        show(Look.HIDDEN);
    }

    void showButton() {
        show(Look.BUTTON);
    }

    void showListening(boolean held) {
        text.setText("");
        finish.setVisibility(held ? GONE : VISIBLE);
        cancel.setVisibility(held ? GONE : VISIBLE);
        show(Look.LISTENING);
    }

    void showWorking() {
        show(Look.WORKING);
    }

    void showMessage(String message) {
        text.setText(message);
        show(Look.MESSAGE);
    }

    void setPreview(String heard) {
        if (look == Look.LISTENING || look == Look.WORKING) {
            text.setText(heard);
            arrange();
        }
    }

    void setLevel(float level) {
        wave.level = level;
    }

    void remove() {
        look = Look.HIDDEN;
        detach();
    }

    private void show(Look next) {
        look = next;
        apply();
        if (next == Look.HIDDEN) {
            detach();
        } else if (!attached) {
            move();
            try {
                windows.addView(this, at);
                attached = true;
            } catch (RuntimeException e) {
                // The permission was just switched off
                attached = false;
            }
        } else {
            move();
        }
    }

    private void detach() {
        if (!attached) return;
        attached = false;
        try {
            windows.removeViewImmediate(this);
        } catch (RuntimeException ignored) {
            // Already gone
        }
    }

    private void apply() {
        boolean small = look == Look.BUTTON || look == Look.HIDDEN;
        // Not GONE: a finger may still be holding it, and that must keep counting
        button.setVisibility(small ? VISIBLE : INVISIBLE);
        bar.setVisibility(small ? GONE : VISIBLE);
        if (look == Look.WORKING || look == Look.MESSAGE) {
            cancel.setVisibility(look == Look.WORKING ? VISIBLE : GONE);
            finish.setVisibility(GONE);
        }
        wave.setVisibility(look == Look.MESSAGE ? GONE : VISIBLE);
        wave.run(look == Look.LISTENING, look == Look.WORKING);
        arrange();
    }

    private void arrange() {
        boolean message = look == Look.MESSAGE;
        // While listening the newest words matter, in a message the first ones
        text.setEllipsize(message ? TextUtils.TruncateAt.END : TextUtils.TruncateAt.START);
        text.setVisibility(text.length() == 0 ? GONE : VISIBLE);
        int room = Math.max(dp(120), Math.min(screenWidth - dp(24), dp(400)));
        text.setMaxWidth(room - (message ? dp(40) : dp(180)));
        text.setPadding(message ? dp(13) : 0, dp(6), dp(13), dp(6));
    }

    private void move() {
        if (screenWidth == 0) return;
        int width = getWidth();
        int size = look == Look.BUTTON || look == Look.HIDDEN ? dp(46) : dp(52);
        if (look == Look.BUTTON || look == Look.HIDDEN) {
            at.x = onLeft ? dp(10) : screenWidth - size - dp(10);
        } else {
            if (width <= dp(46)) {
                measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED);
                width = getMeasuredWidth();
            }
            at.x = (screenWidth - width) / 2;
        }
        at.y = clampLift(floor, lift, size, dp(8), dp(40));
        if (attached) windows.updateViewLayout(this, at);
    }

    /** Distance from the top of the screen that keeps something `size` high above the keyboard. */
    static int clampLift(int floor, int lift, int size, int gap, int top) {
        return Math.max(top, floor - size - Math.max(gap, lift));
    }

    /**
     * The top of a text box that sits on the keyboard, else the top of the keyboard. A page to write
     * on, or a box further up the screen, is not in the way.
     */
    static int floorAbove(int keyboardTop, int boxTop, int boxBottom, int screenHeight) {
        boolean onKeyboard = boxTop < keyboardTop && keyboardTop - boxBottom < screenHeight / 14;
        boolean low = keyboardTop - boxTop < screenHeight / 4;
        return onKeyboard && low ? boxTop : keyboardTop;
    }

    private ImageView icon(int drawable, GradientDrawable back, int tint, String label, int padding) {
        ImageView v = new ImageView(getContext());
        v.setImageResource(drawable);
        v.setColorFilter(tint);
        v.setBackground(new RippleDrawable(ColorStateList.valueOf(0x40FFFFFF), back, null));
        v.setPadding(dp(padding), dp(padding), dp(padding), dp(padding));
        v.setContentDescription(label);
        return v;
    }

    private GradientDrawable round(int color, int line) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(40));
        if (line != 0) d.setStroke(Math.max(1, dp(1) / 2), line);
        return d;
    }

    private int dp(float v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private final class ButtonTouch implements OnTouchListener {
        private final int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
        private float downX;
        private float downY;
        private int startX;
        private int startY;
        private boolean dragging;
        private boolean holding;
        private final Runnable hold = () -> {
            holding = true;
            performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
            actions.onStart(true);
        };

        @Override
        public boolean onTouch(View v, MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = e.getRawX();
                    downY = e.getRawY();
                    startX = at.x;
                    startY = at.y;
                    dragging = holding = false;
                    postDelayed(hold, HOLD_MS);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = e.getRawX() - downX;
                    float dy = e.getRawY() - downY;
                    if (!holding && !dragging && Math.hypot(dx, dy) > slop) {
                        dragging = true;
                        removeCallbacks(hold);
                    }
                    if (dragging && attached) {
                        at.x = Math.round(startX + dx);
                        at.y = Math.round(startY + dy);
                        windows.updateViewLayout(VoiceBar.this, at);
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    removeCallbacks(hold);
                    if (holding) {
                        actions.onFinish();
                    } else if (dragging) {
                        onLeft = at.x + dp(23) < screenWidth / 2;
                        lift = Math.max(dp(8), Math.min(floor - dp(46), floor - at.y - dp(46)));
                        saved.edit().putBoolean("left", onLeft).putInt("lift", lift).apply();
                        move();
                    } else if (e.getActionMasked() == MotionEvent.ACTION_UP) {
                        performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
                        actions.onStart(false);
                    }
                    dragging = holding = false;
                    return true;
                default:
                    return false;
            }
        }
    }

    /** Bars that follow the voice, and a slow ripple while the text is being written. */
    private static final class Wave extends View {
        private static final int BARS = 11;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final ValueAnimator clock = ValueAnimator.ofFloat(0, 1);
        private boolean working;
        private float smooth;
        float level;

        Wave(Context context) {
            super(context);
            clock.setDuration(1000);
            clock.setRepeatCount(ValueAnimator.INFINITE);
            clock.addUpdateListener(a -> invalidate());
        }

        void run(boolean listening, boolean working) {
            this.working = working;
            if (listening || working) {
                if (!clock.isStarted()) clock.start();
            } else {
                clock.cancel();
                smooth = level = 0;
            }
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float t = SystemClock.uptimeMillis() / 1000f;
            smooth += (level - smooth) * (level > smooth ? 0.45f : 0.14f);
            float step = getWidth() / (float) BARS;
            float thick = step * 0.52f;
            for (int i = 0; i < BARS; i++) {
                float middle = 1 - Math.abs(i - (BARS - 1) / 2f) / (BARS / 2f) * 0.65f;
                float tall;
                if (working) {
                    float pulse = (float) Math.max(0, Math.sin(t * 5 - i * 0.55));
                    tall = 0.16f + 0.26f * pulse;
                    paint.setColor(Color.argb(Math.round(110 + 145 * pulse), 217, 160, 91));
                } else {
                    float wobble = 0.6f + 0.4f * (float) Math.sin(t * 9 + i * 1.7);
                    tall = 0.14f + 0.86f * smooth * middle * wobble;
                    paint.setColor(LIGHT);
                }
                float half = Math.max(thick / 2, getHeight() * tall / 2);
                float x = step * (i + 0.5f);
                canvas.drawRoundRect(x - thick / 2, getHeight() / 2f - half, x + thick / 2, getHeight() / 2f + half, thick, thick, paint);
            }
        }
    }
}
