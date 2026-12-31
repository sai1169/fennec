#import <Cocoa/Cocoa.h>
#import <CoreAudio/CoreAudio.h>
#import <ApplicationServices/ApplicationServices.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdio.h>
#import <string.h>
#import <unistd.h>

@interface FennecFloatingPanel : NSPanel
@end

@implementation FennecFloatingPanel
- (BOOL)canBecomeKeyWindow {
    return YES;
}
- (BOOL)canBecomeMainWindow {
    return NO;
}
@end

static void clear_webview_backgrounds(NSView *view) {
    if (!view) return;
    view.wantsLayer = YES;
    if (view.layer) {
        view.layer.backgroundColor = CGColorGetConstantColor(kCGColorClear);
        view.layer.opaque = NO;
    }
    if ([view isKindOfClass:[WKWebView class]] ||
        [NSStringFromClass([view class]) containsString:@"WKWebView"] ||
        [NSStringFromClass([view class]) containsString:@"WryWebView"]) {
        @try {
            [view setValue:@NO forKey:@"drawsBackground"];
        } @catch (NSException *ignored) {
        }
    }
    for (NSView *sub in view.subviews) {
        clear_webview_backgrounds(sub);
    }
}

/// Converts a Tauri NSWindow into a true transparent, non-activating macOS NSPanel
/// that floats smoothly over ALL Desktop Spaces and Fullscreen apps without stealing focus.
void fennec_configure_floating_panel(void *ns_window_ptr) {
    if (!ns_window_ptr) return;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;

    void (^apply)(void) = ^{
        Class origClass = object_getClass(win);
        Class panelClass = [FennecFloatingPanel class];
        if (![win isKindOfClass:panelClass] &&
            class_getInstanceSize(panelClass) <= class_getInstanceSize(origClass)) {
            object_setClass(win, panelClass);
        }

        NSWindowStyleMask mask = win.styleMask;
        mask |= NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel;
        mask &= ~(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable);
        [win setStyleMask:mask];

        if ([win isKindOfClass:[NSPanel class]]) {
            NSPanel *panel = (NSPanel *)win;
            panel.floatingPanel = YES;
            panel.becomesKeyOnlyIfNeeded = YES;
            panel.worksWhenModal = YES;
        }

        win.opaque = NO;
        win.backgroundColor = [NSColor clearColor];
        win.hasShadow = NO;
        win.hidesOnDeactivate = NO;
        win.canHide = NO;
        win.movableByWindowBackground = NO;
        win.ignoresMouseEvents = NO;

        win.level = NSStatusWindowLevel;
        win.collectionBehavior =
            NSWindowCollectionBehaviorCanJoinAllSpaces |
            NSWindowCollectionBehaviorFullScreenAuxiliary |
            NSWindowCollectionBehaviorStationary |
            NSWindowCollectionBehaviorIgnoresCycle;

        clear_webview_backgrounds(win.contentView);
        [win orderOut:nil];
    };

    if ([NSThread isMainThread]) {
        apply();
    } else {
        dispatch_async(dispatch_get_main_queue(), apply);
    }
}

/// Hides the floating panel completely when idle so it never obstructs screen corners.
void fennec_hide_floating_panel(void *ns_window_ptr) {
    if (!ns_window_ptr) return;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
    void (^apply)(void) = ^{
        [win orderOut:nil];
    };
    if ([NSThread isMainThread]) {
        apply();
    } else {
        dispatch_async(dispatch_get_main_queue(), apply);
    }
}

/// Anchors the floating capsule cleanly to the active screen's right edge / bottom-right corner
/// without activating the app or stealing cursor focus.
void fennec_position_floating_panel(void *ns_window_ptr, double width, double height, bool anchor_right_center) {
    if (!ns_window_ptr) return;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;

    void (^apply)(void) = ^{
        clear_webview_backgrounds(win.contentView);

        NSPoint mouse = [NSEvent mouseLocation];
        NSScreen *target = [NSScreen mainScreen];
        for (NSScreen *scr in [NSScreen screens]) {
            if (NSPointInRect(mouse, scr.frame)) {
                target = scr;
                break;
            }
        }
        if (!target) return;

        NSRect vf = target.visibleFrame;
        CGFloat marginRight = 12.0;
        CGFloat marginBottom = 16.0;

        CGFloat x = NSMaxX(vf) - (CGFloat)width - marginRight;
        CGFloat y = anchor_right_center
            ? (vf.origin.y + (vf.size.height - (CGFloat)height) * 0.5)
            : (vf.origin.y + marginBottom);

        NSRect nextFrame = NSMakeRect(round(x), round(y), width, height);
        [win setFrame:nextFrame display:YES animate:NO];
        win.level = NSStatusWindowLevel;
        [win orderFrontRegardless];
    };

    if ([NSThread isMainThread]) {
        apply();
    } else {
        dispatch_async(dispatch_get_main_queue(), apply);
    }
}

int fennec_is_text_input_focused(void);

static void post_cmd_v(void) {
    // A private source ignores keys the user is still holding, such as fn
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    for (int down = 1; down >= 0; down--) {
        CGEventRef e = CGEventCreateKeyboardEvent(src, (CGKeyCode)9 /* V */, down);
        if (!e) continue;
        CGEventSetFlags(e, kCGEventFlagMaskCommand);
        CGEventPost(kCGSessionEventTap, e);
        CFRelease(e);
        if (down) usleep(6000);
    }
    if (src) CFRelease(src);
}

/// Types `utf8` into the focused field by pasting it, then puts back whatever was on the clipboard,
/// including pictures and files.
/// Returns 1 = pasted, 0 = Accessibility is off, 2 = nothing to type into. In the last two cases the
/// text is left on the clipboard.
int fennec_paste_text(const char *utf8) {
    NSString *text = utf8 ? [NSString stringWithUTF8String:utf8] : nil;
    if (text.length == 0) return 2;
    bool trusted = AXIsProcessTrusted();
    int focused = trusted ? fennec_is_text_input_focused() : -1;

    __block int result = 1;
    dispatch_block_t work = ^{
        NSPasteboard *pb = NSPasteboard.generalPasteboard;
        if (!trusted || focused == 0) {
            [pb clearContents];
            [pb setString:text forType:NSPasteboardTypeString];
            result = trusted ? 2 : 0;
            return;
        }
        NSMutableArray<NSPasteboardItem *> *saved = [NSMutableArray array];
        for (NSPasteboardItem *item in pb.pasteboardItems) {
            NSPasteboardItem *copy = [NSPasteboardItem new];
            for (NSPasteboardType type in item.types) {
                NSData *d = [item dataForType:type];
                if (d) [copy setData:d forType:type];
            }
            [saved addObject:copy];
        }
        [pb clearContents];
        NSPasteboardItem *item = [NSPasteboardItem new];
        [item setString:text forType:NSPasteboardTypeString];
        // Clipboard managers skip items marked like this
        [item setData:[NSData data] forType:@"org.nspasteboard.TransientType"];
        [pb writeObjects:@[ item ]];
        NSInteger ours = pb.changeCount;
        post_cmd_v();
        // Slow apps read the clipboard late, so wait before restoring it. Skip if something new was copied.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            if (pb.changeCount != ours) return;
            [pb clearContents];
            if (saved.count) [pb writeObjects:saved];
        });
    };
    if (NSThread.isMainThread) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return result;
}

double fennec_idle_seconds(void) {
    return CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState, kCGAnyInputEventType);
}

/// Keeps the app fully awake while its window is hidden, so dictation starts at once.
static id g_activity;
void fennec_stay_responsive(void) {
    g_activity = [NSProcessInfo.processInfo
        beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
                          reason:@"Waiting for the voice key"];
}

/// Asks macOS to let Fennec type, and opens the right settings page. Called only when the user asks.
/// Returns 1 if it is already allowed.
int fennec_prompt_accessibility_permission(void) {
    if (AXIsProcessTrusted()) return 1;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        // After an update, macOS keeps listing the old version as allowed while blocking the new one,
        // and switching it on again does nothing. Removing our own old entry makes the question work.
        NSString *me = NSBundle.mainBundle.bundleIdentifier;
        if (me.length) {
            NSTask *reset = [NSTask new];
            reset.executableURL = [NSURL fileURLWithPath:@"/usr/bin/tccutil"];
            reset.arguments = @[ @"reset", @"Accessibility", me ];
            reset.standardOutput = reset.standardError = NSFileHandle.fileHandleWithNullDevice;
            if ([reset launchAndReturnError:nil]) [reset waitUntilExit];
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{ (__bridge id)kAXTrustedCheckOptionPrompt : @YES });
            [NSWorkspace.sharedWorkspace
                openURL:[NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]];
        });
    });
    return 0;
}

/// Zero-subprocess (<0.05ms) in-memory frontmost application display name via NSWorkspace.
int fennec_get_frontmost_app_name(char *out_buf, int buf_len) {
    if (!out_buf || buf_len <= 1) return 0;
    out_buf[0] = '\0';
    NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (!app) return 0;
    NSString *name = app.localizedName;
    if (!name || name.length == 0) return 0;
    const char *utf8 = [name UTF8String];
    if (!utf8) return 0;
    int n = snprintf(out_buf, (size_t)buf_len, "%s", utf8);
    return (n > 0) ? n : 0;
}

/// Checks via macOS Accessibility whether a non-editable surface (like Desktop/Button) is focused.
/// Forgiving for Electron/Chromium/WebKit editors (AXWebArea/AXGroup/AXUnknown) so Chrome, Discord,
/// WhatsApp, Slack, Cursor, and Notion NEVER suffer false-negative "no textbox" rejections!
/// Returns: 1 = editable/likely textbox, 0 = definitely NOT a textbox, -1 = unknown / no permission.
int fennec_is_text_input_focused(void) {
    if (!AXIsProcessTrusted()) {
        return -1;
    }

    AXUIElementRef systemWide = AXUIElementCreateSystemWide();
    if (!systemWide) return -1;

    CFTypeRef focusedObj = NULL;
    AXError err = AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute, &focusedObj);
    CFRelease(systemWide);

    if (err != kAXErrorSuccess || !focusedObj) {
        // Many Electron/Chromium apps return kAXErrorNoValue when accessibility isn't activated yet;
        // be forgiving (Postel's law) and allow Cmd+V attempt instead of blocking the user.
        return -1;
    }

    AXUIElementRef elem = (AXUIElementRef)focusedObj;
    int result = 1; // Optimistic default unless positively identified as non-editable chrome

    CFTypeRef roleRef = NULL;
    NSString *role = nil;
    if (AXUIElementCopyAttributeValue(elem, kAXRoleAttribute, &roleRef) == kAXErrorSuccess && roleRef) {
        if (CFGetTypeID(roleRef) == CFStringGetTypeID()) {
            role = [(__bridge NSString *)roleRef copy];
        }
        CFRelease(roleRef);
    }

    // Positively editable roles
    if (role && ([role isEqualToString:@"AXTextField"] ||
                 [role isEqualToString:@"AXTextArea"] ||
                 [role isEqualToString:@"AXComboBox"] ||
                 [role isEqualToString:@"AXSearchField"] ||
                 [role isEqualToString:@"AXWebArea"])) {
        CFRelease(focusedObj);
        return 1;
    }

    // Check explicit editable attributes
    Boolean settable = false;
    if (AXUIElementIsAttributeSettable(elem, kAXSelectedTextAttribute, &settable) == kAXErrorSuccess && settable) {
        CFRelease(focusedObj);
        return 1;
    }
    CFTypeRef editableRef = NULL;
    if (AXUIElementCopyAttributeValue(elem, CFSTR("AXEditable"), &editableRef) == kAXErrorSuccess && editableRef) {
        Boolean isEd = (CFGetTypeID(editableRef) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)editableRef));
        CFRelease(editableRef);
        if (isEd) {
            CFRelease(focusedObj);
            return 1;
        }
    }

    // Only reject when we are 100% certain the focused element is non-editable UI chrome
    if (role && ([role isEqualToString:@"AXApplication"] ||
                 [role isEqualToString:@"AXDesktop"] ||
                 [role isEqualToString:@"AXButton"] ||
                 [role isEqualToString:@"AXCheckBox"] ||
                 [role isEqualToString:@"AXRadioButton"] ||
                 [role isEqualToString:@"AXMenuItem"] ||
                 [role isEqualToString:@"AXMenuBar"] ||
                 [role isEqualToString:@"AXMenu"] ||
                 [role isEqualToString:@"AXImage"] ||
                 [role isEqualToString:@"AXToolbar"] ||
                 [role isEqualToString:@"AXScrollBar"])) {
        result = 0;
    }

    CFRelease(focusedObj);
    return result;
}

/// Zero-subprocess, <0.2ms CoreAudio query of all processes currently using macOS audio input or output.
int fennec_list_active_audio_clients(char *out_buf, int buf_len) {
    if (!out_buf || buf_len <= 1) return -1;
    out_buf[0] = '\0';

    AudioObjectPropertyAddress listAddr = {
        kAudioHardwarePropertyProcessObjectList,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };

    UInt32 dataSize = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize);
    if (status != noErr || dataSize == 0) {
        return 0;
    }

    UInt32 count = dataSize / (UInt32)sizeof(AudioObjectID);
    AudioObjectID *procs = (AudioObjectID *)malloc(dataSize);
    if (!procs) return -1;

    status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize, procs);
    if (status != noErr) {
        free(procs);
        return -1;
    }

    int written = 0;
    for (UInt32 i = 0; i < count; i++) {
        AudioObjectID procID = procs[i];

        UInt32 isIn = 0;
        UInt32 sz = sizeof(UInt32);
        AudioObjectPropertyAddress inAddr = {
            kAudioProcessPropertyIsRunningInput,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        AudioObjectGetPropertyData(procID, &inAddr, 0, NULL, &sz, &isIn);

        UInt32 isOut = 0;
        sz = sizeof(UInt32);
        AudioObjectPropertyAddress outAddr = {
            kAudioProcessPropertyIsRunningOutput,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        AudioObjectGetPropertyData(procID, &outAddr, 0, NULL, &sz, &isOut);

        if (isIn == 0 && isOut == 0) {
            continue;
        }

        pid_t pid = 0;
        sz = sizeof(pid_t);
        AudioObjectPropertyAddress pidAddr = {
            kAudioProcessPropertyPID,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        AudioObjectGetPropertyData(procID, &pidAddr, 0, NULL, &sz, &pid);

        CFStringRef cfBundle = NULL;
        sz = sizeof(CFStringRef);
        AudioObjectPropertyAddress bundleAddr = {
            kAudioProcessPropertyBundleID,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        char bundleStr[256] = "";
        if (AudioObjectGetPropertyData(procID, &bundleAddr, 0, NULL, &sz, &cfBundle) == noErr && cfBundle) {
            CFStringGetCString(cfBundle, bundleStr, sizeof(bundleStr), kCFStringEncodingUTF8);
            CFRelease(cfBundle);
        }

        int n = snprintf(
            out_buf + written,
            (size_t)(buf_len - written),
            "%d|%u|%u|%s\n",
            (int)pid,
            (unsigned int)isIn,
            (unsigned int)isOut,
            bundleStr
        );
        if (n <= 0 || written + n >= buf_len) {
            break;
        }
        written += n;
    }

    free(procs);
    return written;
}

// ============================================================================
// Native macOS CGEventTap Hold-to-Talk + Double-Tap Hands-Free Dictation Engine
// ============================================================================
// Actions passed to Rust callback:
//   1 = START_HOLD         (key pressed down -> start recording immediately at 0ms)
//   2 = LOCK_HANDS_FREE    (double-tapped within grace window -> lock hands-free)
//   3 = STOP_AND_INSERT    (released after hold >= 280ms OR tapped during hands-free)
//   4 = CANCEL             (brief single tap < 280ms with no 2nd tap OR Escape in hands-free)
typedef void (*FennecHotkeyCallback)(int action);

void fennec_bar_listening(bool hands_free);
void fennec_bar_working(void);
void fennec_bar_hide(void);

enum {
    HK_IDLE = 0,
    HK_HOLDING = 1,
    HK_WAIT_SECOND_TAP = 2,
    HK_HANDS_FREE_PRESS2 = 3,
    HK_HANDS_FREE = 4
};

static FennecHotkeyCallback g_hk_callback = NULL;
static CFMachPortRef g_event_tap = NULL;
static dispatch_queue_t g_hk_queue = NULL;

// Trigger configuration (atomic / mutated under g_hk_queue)
static volatile int g_trigger_key_code = 63;       // Default: fn / Globe
static volatile bool g_trigger_is_modifier = true;
static volatile bool g_trigger_match_iso = false;  // Also accept keyCode 10 (§ below Esc on ISO)
static volatile bool g_trigger_paused = false;     // Temporarily paused while binding key in Settings

// State machine variables (accessed strictly on g_hk_queue or event tap synchronized via queue)
static int g_hk_state = HK_IDLE;
static uint64_t g_press_down_ms = 0;
static uint64_t g_tap_generation = 0;
static bool g_mod_currently_down = false;

static uint64_t monotonic_ms(void) {
    return (uint64_t)(CACurrentMediaTime() * 1000.0);
}

static void emit_hk_action(int action) {
    FennecHotkeyCallback cb = g_hk_callback;
    if (cb) {
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
            cb(action);
        });
    }
}

void fennec_set_dictation_trigger(int key_code, bool is_modifier, bool match_iso_grave) {
    if (!g_hk_queue) {
        g_trigger_key_code = key_code;
        g_trigger_is_modifier = is_modifier;
        g_trigger_match_iso = match_iso_grave;
        return;
    }
    dispatch_async(g_hk_queue, ^{
        g_trigger_key_code = key_code;
        g_trigger_is_modifier = is_modifier;
        g_trigger_match_iso = match_iso_grave;
        g_hk_state = HK_IDLE;
        g_mod_currently_down = false;
        g_tap_generation++;
    });
}

void fennec_set_hotkey_capture_paused(bool paused) {
    g_trigger_paused = paused;
}

void fennec_reset_hotkey_state(void) {
    if (!g_hk_queue) {
        g_hk_state = HK_IDLE;
        return;
    }
    dispatch_async(g_hk_queue, ^{
        g_hk_state = HK_IDLE;
        g_mod_currently_down = false;
        g_tap_generation++;
    });
}

static bool matches_trigger_code(int64_t code) {
    int target = g_trigger_key_code;
    if (target < 0) return false;
    if (code == target) return true;
    if (!g_trigger_is_modifier && g_trigger_match_iso && target == 50 && code == 10) {
        return true;
    }
    return false;
}

static void handle_trigger_down(void) {
    uint64_t now = monotonic_ms();
    dispatch_async(g_hk_queue, ^{
        if (g_hk_state == HK_IDLE) {
            g_hk_state = HK_HOLDING;
            g_press_down_ms = now;
            uint64_t my_gen = ++g_tap_generation;
            emit_hk_action(1); // START_HOLD: the microphone opens right away
            // The bar waits a moment, so a stray tap or fn+arrow does not flash it
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 130 * NSEC_PER_MSEC), g_hk_queue, ^{
                if (g_hk_state == HK_HOLDING && g_tap_generation == my_gen) fennec_bar_listening(false);
            });
        } else if (g_hk_state == HK_WAIT_SECOND_TAP) {
            // Second tap arrived inside 360ms grace window -> LOCK HANDS-FREE!
            g_hk_state = HK_HANDS_FREE_PRESS2;
            g_tap_generation++; // cancels pending single-tap cancel timer!
            emit_hk_action(2); // LOCK_HANDS_FREE
            fennec_bar_listening(true);
        } else if (g_hk_state == HK_HANDS_FREE) {
            // Single tap while hands-free -> STOP & INSERT!
            g_hk_state = HK_IDLE;
            g_tap_generation++;
            fennec_bar_working();
            emit_hk_action(3); // STOP_AND_INSERT
        }
    });
}

static void handle_trigger_up(void) {
    uint64_t now = monotonic_ms();
    dispatch_async(g_hk_queue, ^{
        if (g_hk_state == HK_HOLDING) {
            uint64_t held_ms = (now >= g_press_down_ms) ? (now - g_press_down_ms) : 0;
            if (held_ms >= 280) {
                // Push-to-Talk hold released -> STOP & INSERT!
                g_hk_state = HK_IDLE;
                g_tap_generation++;
                fennec_bar_working();
            emit_hk_action(3); // STOP_AND_INSERT
            } else {
                // Quick tap #1 (< 280ms): stay listening briefly in case Tap #2 locks Hands-Free
                g_hk_state = HK_WAIT_SECOND_TAP;
                uint64_t my_gen = ++g_tap_generation;
                dispatch_after(
                    dispatch_time(DISPATCH_TIME_NOW, (int64_t)(360 * NSEC_PER_MSEC)),
                    g_hk_queue,
                    ^{
                        if (g_hk_state == HK_WAIT_SECOND_TAP && g_tap_generation == my_gen) {
                            // No 2nd tap -> discard accidental brief tap cleanly
                            g_hk_state = HK_IDLE;
                            fennec_bar_hide();
                emit_hk_action(4); // CANCEL
                        }
                    }
                );
            }
        } else if (g_hk_state == HK_HANDS_FREE_PRESS2) {
            // Releasing the 2nd tap keeps recording running in HANDS-FREE mode!
            g_hk_state = HK_HANDS_FREE;
        }
    });
}

/// Another key was pressed while the trigger was held: that is a shortcut such as fn+Delete, not speech.
static void cancel_if_holding(void) {
    dispatch_async(g_hk_queue, ^{
        if (g_hk_state != HK_HOLDING && g_hk_state != HK_WAIT_SECOND_TAP) return;
        g_hk_state = HK_IDLE;
        g_tap_generation++;
        fennec_bar_hide();
        emit_hk_action(4);
    });
}

/// Dictation was started or ended by a button instead of the key, so keep the key in step with it.
void fennec_set_hands_free(bool on) {
    if (!g_hk_queue) return;
    dispatch_async(g_hk_queue, ^{
        g_hk_state = on ? HK_HANDS_FREE : HK_IDLE;
        g_tap_generation++;
    });
}

static CGEventFlags modifier_flag_for_keycode(int key_code) {
    switch (key_code) {
        case 54: // Right Command
        case 55: // Left Command
            return kCGEventFlagMaskCommand;
        case 58: // Left Option
        case 61: // Right Option
            return kCGEventFlagMaskAlternate;
        case 59: // Left Control
        case 62: // Right Control
            return kCGEventFlagMaskControl;
        case 56: // Left Shift
        case 60: // Right Shift
            return kCGEventFlagMaskShift;
        case 57: // Caps Lock
            return kCGEventFlagMaskAlphaShift;
        case 63: // Fn / Globe
            return kCGEventFlagMaskSecondaryFn;
        default:
            return 0;
    }
}

static CGEventRef hotkey_tap_callback(
    CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *refcon
) {
    (void)proxy;
    (void)refcon;

    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (g_event_tap) {
            CGEventTapEnable(g_event_tap, true);
        }
        return event;
    }

    if (g_trigger_paused || g_trigger_key_code < 0) {
        return event;
    }

    int64_t keyCode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    CGEventFlags flags = CGEventGetFlags(event);

    // Pressing Escape (keyCode 53) while in hands-free mode cancels cleanly
    if (type == kCGEventKeyDown && keyCode == 53 && g_hk_state == HK_HANDS_FREE) {
        dispatch_async(g_hk_queue, ^{
            if (g_hk_state == HK_HANDS_FREE) {
                g_hk_state = HK_IDLE;
                g_tap_generation++;
                fennec_bar_hide();
                emit_hk_action(4); // CANCEL
            }
        });
        return NULL;
    }

    // Modifier trigger mode (e.g. Right Option, Right Command, Right Control, Fn, CapsLock)
    if (g_trigger_is_modifier) {
        if (type == kCGEventKeyDown) cancel_if_holding();
        if (type == kCGEventFlagsChanged && matches_trigger_code(keyCode)) {
            CGEventFlags mask = modifier_flag_for_keycode(g_trigger_key_code);
            bool nowDown = (flags & mask) != 0;
            if (nowDown && !g_mod_currently_down) {
                g_mod_currently_down = true;
                handle_trigger_down();
            } else if (!nowDown && g_mod_currently_down) {
                g_mod_currently_down = false;
                handle_trigger_up();
            }
            // fn has no job of its own, so keep it from every other app. Option, Command and the
            // like must pass through or normal shortcuts would break.
            if (g_trigger_key_code == 63) return NULL;
        }
        return event;
    }

    // Regular key trigger mode (e.g. key below Esc: keyCode 50 [₹ / `] or 10 [§], F5, etc.)
    if (!matches_trigger_code(keyCode)) {
        return event;
    }

    // Let Cmd+` (switch windows), Shift+` (~), Option+` (` / ₹), Ctrl+` pass straight through untouched!
    CGEventFlags modMask =
        kCGEventFlagMaskCommand |
        kCGEventFlagMaskControl |
        kCGEventFlagMaskAlternate |
        kCGEventFlagMaskShift;
    if ((flags & modMask) != 0) {
        return event;
    }

    if (type == kCGEventKeyDown) {
        int64_t isRepeat = CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat);
        if (isRepeat != 0) {
            // Swallow auto-repeats completely so holding never types ₹₹₹₹₹!
            return NULL;
        }
        handle_trigger_down();
        return NULL; // Suppress raw keystroke
    }

    if (type == kCGEventKeyUp) {
        handle_trigger_up();
        return NULL; // Suppress raw key-up
    }

    return event;
}

static CFMachPortRef create_first_tap(void) {
    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp) | CGEventMaskBit(kCGEventFlagsChanged);
    // The hardware level comes before every app that listens at the session level. Within a level the
    // newest listener is asked first.
    CFMachPortRef tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, hotkey_tap_callback, NULL);
    if (!tap) tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, hotkey_tap_callback, NULL);
    return tap;
}

/// How many other apps listen for keys at the hardware level, where they could get in front of us.
static uint32_t rival_taps(void) {
    CGEventTapInformation taps[64];
    uint32_t n = 0, rivals = 0;
    if (CGGetEventTapList(64, taps, &n) != kCGErrorSuccess) return 0;
    for (uint32_t i = 0; i < n; i++) {
        if (taps[i].tapPoint == kCGHIDEventTap && taps[i].tappingProcess != getpid() &&
            (taps[i].eventsOfInterest & CGEventMaskBit(kCGEventFlagsChanged))) {
            rivals += 1 + (uint32_t)taps[i].eventTapID % 9973; // changes when a rival restarts, too
        }
    }
    return rivals;
}

void fennec_start_hotkey_tap(FennecHotkeyCallback cb) {
    g_hk_callback = cb;
    if (!g_hk_queue) {
        g_hk_queue = dispatch_queue_create_with_target(
            "com.fennec.hotkey.state", DISPATCH_QUEUE_SERIAL, dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0));
    }
    NSThread *thread = [[NSThread alloc] initWithBlock:^{
        // Works as soon as Accessibility is allowed, without a restart
        while (!AXIsProcessTrusted()) [NSThread sleepForTimeInterval:1.0];

        uint32_t seen = 0;
        CFRunLoopSourceRef source = NULL;
        while (true) {
            uint32_t rivals = rival_taps();
            bool dead = g_event_tap && !CGEventTapIsEnabled(g_event_tap);
            // Step back in front whenever another app has added a listener, but never mid-dictation
            if (!g_event_tap || dead || (rivals != seen && g_hk_state == HK_IDLE)) {
                CFMachPortRef next = create_first_tap();
                if (next) {
                    if (source) {
                        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
                        CFRelease(source);
                    }
                    if (g_event_tap) {
                        CFMachPortInvalidate(g_event_tap);
                        CFRelease(g_event_tap);
                    }
                    g_event_tap = next;
                    source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, next, 0);
                    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
                    CGEventTapEnable(next, true);
                }
                seen = rivals;
            }
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 3.0, false);
        }
    }];
    thread.name = @"fennec-voice-key";
    thread.qualityOfService = NSQualityOfServiceUserInteractive;
    [thread start];
}
