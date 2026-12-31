// The voice bar: a capsule at the bottom of the screen that shows Fennec is listening.
// Drawn natively, so it appears at once and moves smoothly even while the main window sleeps.
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <stdatomic.h>
#import <stdbool.h>

#define BAR_COUNT 11
static const CGFloat kHeight = 48;
static const CGFloat kWaveWidth = BAR_COUNT * 6.0 - 3.0;
static const CGFloat kTextMax = 330;
static const CGFloat kPad = 20;

typedef NS_ENUM(int, FennecBarMode) { BarHidden, BarListening, BarHandsFree, BarWorking, BarMessage };
/// 3 = finish and insert, 4 = cancel, 5 = the message's button was pressed
typedef void (*FennecBarCallback)(int action);

static _Atomic float g_level = 0;
static FennecBarCallback g_callback = NULL;

@interface FennecBarPanel : NSPanel
@end
@implementation FennecBarPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

@interface FennecBarButton : NSButton
@property(nonatomic) NSColor *fill;
@end
@implementation FennecBarButton
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)drawRect:(NSRect)r {
    [(self.isHighlighted ? [self.fill blendedColorWithFraction:0.25 ofColor:NSColor.whiteColor] : self.fill) setFill];
    CGFloat radius = NSHeight(self.bounds) / 2;
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:radius yRadius:radius] fill];
    if (self.image) {
        NSSize s = self.image.size;
        [self.image drawInRect:NSMakeRect(NSMidX(self.bounds) - s.width / 2, NSMidY(self.bounds) - s.height / 2, s.width, s.height)];
    } else {
        NSSize s = self.attributedTitle.size;
        [self.attributedTitle drawAtPoint:NSMakePoint(NSMidX(self.bounds) - s.width / 2, NSMidY(self.bounds) - s.height / 2)];
    }
}
@end

@interface FennecBar : NSObject
@property(nonatomic) FennecBarPanel *panel;
@property(nonatomic) NSView *capsule;
@property(nonatomic) NSTextField *label;
@property(nonatomic) FennecBarButton *cancel, *finish, *action;
@property(nonatomic) NSMutableArray<CALayer *> *bars;
@property(nonatomic) FennecBarMode mode;
@property(nonatomic) NSTimer *timer;
@property(nonatomic) float smooth;
@property(nonatomic) CFTimeInterval startedAt;
@property(nonatomic) uint64_t generation;
@end

@implementation FennecBar

+ (instancetype)shared {
    static FennecBar *bar;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ bar = [FennecBar new]; [bar build]; });
    return bar;
}

static NSImage *symbol(NSString *name, NSColor *color) {
    NSImageSymbolConfiguration *c = [[NSImageSymbolConfiguration configurationWithPointSize:12 weight:NSFontWeightBold]
        configurationByApplyingConfiguration:[NSImageSymbolConfiguration configurationWithPaletteColors:@[ color ]]];
    return [[NSImage imageWithSystemSymbolName:name accessibilityDescription:nil] imageWithSymbolConfiguration:c];
}

- (FennecBarButton *)button:(NSString *)label image:(NSImage *)image fill:(NSColor *)fill action:(SEL)sel {
    FennecBarButton *b = [FennecBarButton new];
    b.bordered = NO;
    b.fill = fill;
    b.image = image;
    b.title = @"";
    b.target = self;
    b.action = sel;
    b.toolTip = label;
    b.accessibilityLabel = label;
    b.hidden = YES;
    [self.capsule addSubview:b];
    return b;
}

- (void)build {
    self.panel = [[FennecBarPanel alloc] initWithContentRect:NSMakeRect(0, 0, 120, kHeight)
                                                   styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                                     backing:NSBackingStoreBuffered
                                                       defer:NO];
    FennecBarPanel *p = self.panel;
    p.opaque = NO;
    p.backgroundColor = NSColor.clearColor;
    p.hasShadow = YES;
    p.level = NSStatusWindowLevel;
    p.hidesOnDeactivate = NO;
    p.canHide = NO; // stays usable after Fennec is hidden with Command-H
    p.releasedWhenClosed = NO;
    p.alphaValue = 0;
    p.title = @"Fennec voice bar";
    p.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary |
                           NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;

    self.capsule = [[NSView alloc] initWithFrame:p.contentView.bounds];
    self.capsule.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.capsule.wantsLayer = YES;
    CALayer *l = self.capsule.layer;
    l.backgroundColor = [NSColor colorWithSRGBRed:0.066 green:0.063 blue:0.058 alpha:0.97].CGColor;
    l.cornerRadius = kHeight / 2;
    l.cornerCurve = kCACornerCurveContinuous;
    l.borderWidth = 1;
    l.borderColor = [NSColor colorWithWhite:1 alpha:0.12].CGColor;
    [p.contentView addSubview:self.capsule];

    self.bars = [NSMutableArray array];
    for (int i = 0; i < BAR_COUNT; i++) {
        CALayer *b = [CALayer layer];
        b.cornerRadius = 1.5;
        b.actions = @{ @"bounds" : NSNull.null, @"position" : NSNull.null, @"backgroundColor" : NSNull.null };
        [l addSublayer:b];
        [self.bars addObject:b];
    }

    self.label = [NSTextField labelWithString:@""];
    self.label.font = [NSFont systemFontOfSize:14 weight:NSFontWeightMedium];
    self.label.textColor = [NSColor colorWithWhite:1 alpha:0.92];
    self.label.maximumNumberOfLines = 1;
    self.label.hidden = YES;
    [self.capsule addSubview:self.label];

    NSColor *quiet = [NSColor colorWithWhite:1 alpha:0.14];
    self.cancel = [self button:@"Cancel" image:symbol(@"xmark", NSColor.whiteColor) fill:quiet action:@selector(onCancel)];
    self.finish = [self button:@"Finish" image:symbol(@"checkmark", [NSColor colorWithWhite:0.07 alpha:1])
                          fill:[NSColor colorWithWhite:0.96 alpha:1] action:@selector(onFinish)];
    self.action = [self button:@"" image:nil fill:[NSColor colorWithSRGBRed:0.85 green:0.61 blue:0.32 alpha:1] action:@selector(onAction)];
}

- (void)onCancel { if (g_callback) g_callback(4); }
- (void)onFinish { if (g_callback) g_callback(3); }
- (void)onAction { if (g_callback) g_callback(5); [self hide]; }

- (NSScreen *)screen {
    NSPoint m = NSEvent.mouseLocation;
    for (NSScreen *s in NSScreen.screens) if (NSPointInRect(m, s.frame)) return s;
    return NSScreen.mainScreen;
}

/// Sizes the capsule to its content and keeps it centred at the bottom of the screen.
- (void)layoutAnimated:(BOOL)animated {
    BOOL hasText = self.label.stringValue.length > 0;
    BOOL message = self.mode == BarMessage;
    BOOL buttons = self.mode == BarHandsFree;
    CGFloat textWidth = hasText ? MIN(message ? 460 : kTextMax, ceil(self.label.intrinsicContentSize.width) + 4) : 0;
    CGFloat side = buttons ? 48 : kPad;
    CGFloat width = side + (message ? 0 : kWaveWidth) + (hasText && !message ? 14 : 0) + textWidth + side;
    CGFloat actionWidth = 0;
    if (message && !self.action.hidden) {
        actionWidth = ceil(self.action.attributedTitle.size.width) + 26;
        width += actionWidth + 6;
    }

    CGFloat waveX = side;
    self.label.frame = NSMakeRect(message ? side : waveX + kWaveWidth + 14, (kHeight - 18) / 2, textWidth, 18);
    self.cancel.hidden = self.finish.hidden = !buttons;
    self.cancel.frame = NSMakeRect(9, 9, 30, 30);
    self.finish.frame = NSMakeRect(width - 39, 9, 30, 30);
    self.action.frame = NSMakeRect(width - actionWidth - 9, 9, actionWidth, 30);
    [self drawBarsFrom:waveX];

    NSRect vf = [self screen].visibleFrame;
    NSRect frame = NSMakeRect(round(NSMidX(vf) - width / 2), NSMinY(vf) + 20, width, kHeight);
    if (animated && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *c) {
            c.duration = 0.16;
            c.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.2:0.9:0.3:1];
            [self.panel.animator setFrame:frame display:YES];
        }];
    } else {
        [self.panel setFrame:frame display:YES];
    }
}

- (void)drawBarsFrom:(CGFloat)x {
    double t = CACurrentMediaTime() - self.startedAt;
    BOOL working = self.mode == BarWorking;
    self.smooth += (atomic_load(&g_level) - self.smooth) * (atomic_load(&g_level) > self.smooth ? 0.5f : 0.14f);
    for (int i = 0; i < BAR_COUNT; i++) {
        double h, alpha = 0.95;
        if (working) {
            double wave = sin(t * 7 - i * 0.55);
            h = 5 + 5 * MAX(0, wave);
            alpha = 0.45 + 0.5 * MAX(0, wave);
        } else {
            double centre = 1 - fabs(i - (BAR_COUNT - 1) / 2.0) / (BAR_COUNT * 0.72);
            double sway = 0.62 + 0.38 * sin(t * (8 + i % 3) + i * 1.7);
            h = 4 + 24 * MIN(1, self.smooth) * centre * sway;
        }
        CALayer *b = self.bars[i];
        b.hidden = self.mode == BarMessage;
        b.backgroundColor = [NSColor colorWithWhite:1 alpha:alpha].CGColor;
        b.bounds = CGRectMake(0, 0, 3, h);
        b.position = CGPointMake(x + i * 6 + 1.5, kHeight / 2);
    }
}

- (void)show:(FennecBarMode)mode {
    BOOL appearing = self.mode == BarHidden || self.panel.alphaValue < 0.05;
    self.generation++;
    self.mode = mode;
    if (appearing) {
        self.startedAt = CACurrentMediaTime();
        self.smooth = 0;
    }
    if (mode != BarMessage) self.action.hidden = YES;
    // While a key is held nothing here is clickable, so let clicks through to the app below
    self.panel.ignoresMouseEvents = !(mode == BarHandsFree || (mode == BarMessage && !self.action.hidden));
    [self layoutAnimated:!appearing];
    [self.panel orderFrontRegardless];
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *c) {
        c.duration = appearing ? 0.1 : 0.05;
        self.panel.animator.alphaValue = 1;
    }];
    if (!self.timer) {
        __weak FennecBar *weak = self;
        self.timer = [NSTimer timerWithTimeInterval:1.0 / 60 repeats:YES block:^(NSTimer *_) {
            FennecBar *me = weak;
            if (me.mode != BarMessage) [me drawBarsFrom:me.mode == BarHandsFree ? 48 : kPad];
        }];
        [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    }
}

- (void)setText:(NSString *)text {
    if (self.mode != BarListening && self.mode != BarHandsFree) return;
    self.label.lineBreakMode = NSLineBreakByTruncatingHead;
    self.label.stringValue = text;
    self.label.hidden = text.length == 0;
    [self layoutAnimated:YES];
}

- (void)message:(NSString *)text action:(NSString *)title seconds:(double)seconds {
    self.label.lineBreakMode = NSLineBreakByTruncatingTail;
    self.label.stringValue = text;
    self.label.hidden = NO;
    self.action.hidden = title.length == 0;
    self.action.accessibilityLabel = title;
    self.action.attributedTitle = [[NSAttributedString alloc] initWithString:title attributes:@{
        NSFontAttributeName : [NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold],
        NSForegroundColorAttributeName : [NSColor colorWithWhite:0.06 alpha:1]
    }];
    [self show:BarMessage];
    uint64_t mine = self.generation;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (self.generation == mine) [self hide];
    });
}

- (void)hide {
    if (self.mode == BarHidden) return;
    self.mode = BarHidden;
    uint64_t mine = ++self.generation;
    self.panel.ignoresMouseEvents = YES;
    [self.timer invalidate];
    self.timer = nil;
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *c) {
        c.duration = 0.12;
        self.panel.animator.alphaValue = 0;
    } completionHandler:^{
        if (self.generation != mine) return;
        [self.panel orderOut:nil];
        self.label.stringValue = @"";
        self.label.hidden = YES;
    }];
}
@end

static void on_main(dispatch_block_t block) {
    if (NSThread.isMainThread) block();
    else dispatch_async(dispatch_get_main_queue(), block);
}

void fennec_bar_set_callback(FennecBarCallback cb) {
    g_callback = cb;
    on_main(^{ (void)[FennecBar shared]; }); // built early, so the first use is instant
}
void fennec_bar_listening(bool hands_free) {
    on_main(^{ [[FennecBar shared] show:hands_free ? BarHandsFree : BarListening]; });
}
void fennec_bar_working(void) { on_main(^{ if ([FennecBar shared].mode != BarHidden) [[FennecBar shared] show:BarWorking]; }); }
void fennec_bar_hide(void) { on_main(^{ [[FennecBar shared] hide]; }); }
void fennec_bar_level(float level) { atomic_store(&g_level, level); }
void fennec_bar_text(const char *utf8) {
    NSString *s = utf8 ? [NSString stringWithUTF8String:utf8] : @"";
    on_main(^{ [[FennecBar shared] setText:s ?: @""]; });
}
void fennec_bar_message(const char *utf8, const char *action, double seconds) {
    NSString *s = utf8 ? [NSString stringWithUTF8String:utf8] : @"";
    NSString *a = action ? [NSString stringWithUTF8String:action] : @"";
    on_main(^{ [[FennecBar shared] message:s ?: @"" action:a ?: @"" seconds:seconds]; });
}
