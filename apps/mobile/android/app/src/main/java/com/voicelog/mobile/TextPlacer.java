package com.voicelog.mobile;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.InputMethod;
import android.annotation.TargetApi;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.SurroundingText;

/** Puts dictated text where the cursor is, in whichever app is open. */
final class TextPlacer {
    private TextPlacer() {}

    /** True if it was typed. Otherwise it is in the clipboard. */
    static boolean place(AccessibilityService service, String text) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && typeLikeKeyboard(service, text)) return true;
        AccessibilityNodeInfo field = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        boolean editable = field != null && field.isEditable() && !field.isPassword();
        if (editable && setText(field, text)) return true;
        copy(service, text);
        return editable && field.performAction(AccessibilityNodeInfo.ACTION_PASTE);
    }

    /** The way a keyboard types, which every app understands. */
    @TargetApi(Build.VERSION_CODES.TIRAMISU)
    private static boolean typeLikeKeyboard(AccessibilityService service, String text) {
        InputMethod input = service.getInputMethod();
        if (input == null || !input.getCurrentInputStarted()) return false;
        InputMethod.AccessibilityInputConnection field = input.getCurrentInputConnection();
        if (field == null) return false;
        SurroundingText around = field.getSurroundingText(1, 0, 0);
        String before = around == null ? "" : around.getText().subSequence(0, around.getSelectionStart()).toString();
        field.commitText(spaced(before, text), 1, null);
        return true;
    }

    private static boolean setText(AccessibilityNodeInfo field, String text) {
        boolean empty = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && field.isShowingHintText();
        String now = empty || field.getText() == null ? "" : field.getText().toString();
        int from = field.getTextSelectionStart();
        int to = field.getTextSelectionEnd();
        if (from < 0 || to < 0 || from > now.length() || to > now.length()) from = to = now.length();
        int start = Math.min(from, to);
        String added = spaced(now.substring(0, start), text);
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
            now.substring(0, start) + added + now.substring(Math.max(from, to)));
        if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false;
        Bundle cursor = new Bundle();
        cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start + added.length());
        cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, start + added.length());
        field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, cursor);
        return true;
    }

    /** Adds the space a person would type between the last word and the new ones. */
    static String spaced(String before, String text) {
        if (before.isEmpty() || text.isEmpty()) return text;
        char last = before.charAt(before.length() - 1);
        boolean glued = Character.isWhitespace(last) || "([{\"'/@#-".indexOf(last) >= 0;
        return glued || !Character.isLetterOrDigit(text.codePointAt(0)) ? text : " " + text;
    }

    static void copy(Context context, String text) {
        ClipboardManager clipboard = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) clipboard.setPrimaryClip(ClipData.newPlainText("Fennec", text));
    }

    /** Fennec stays away from passwords and PINs. */
    static boolean isSecret(AccessibilityService service) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InputMethod input = service.getInputMethod();
            EditorInfo field = input != null && input.getCurrentInputStarted() ? input.getCurrentInputEditorInfo() : null;
            if (field != null) return isSecretType(field.inputType);
        }
        AccessibilityNodeInfo field = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        return field != null && field.isPassword();
    }

    static boolean isSecretType(int inputType) {
        int kind = inputType & InputType.TYPE_MASK_CLASS;
        int variation = inputType & InputType.TYPE_MASK_VARIATION;
        if (kind == InputType.TYPE_CLASS_NUMBER) return variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD;
        return kind == InputType.TYPE_CLASS_TEXT
            && (variation == InputType.TYPE_TEXT_VARIATION_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
    }
}
