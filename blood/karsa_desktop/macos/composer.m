// The write box's text view: an NSTextView laid over the slot Blood keeps for it, so that typing,
// input methods, dead keys, undo and the Edit menu are those of macOS. view_composer.blood places
// it, hides it under overlays and reads it; what the user does in it is announced by one byte on
// the socket the window already waits on.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

extern void *blood_mac_nswindow(uint64_t host);

// The bits of karsa_composer_events.
enum {
    EV_SUBMIT = 1,
    EV_ESCAPE = 2,
    EV_SIDEBAR = 4,
    EV_NEW = 8,
    EV_SEARCH = 16,
    EV_SETUP = 32,
    EV_KEYS = 64,
    EV_PAGE_UP = 128,
    EV_PAGE_DOWN = 256,
    EV_TOP = 512,
    EV_BOTTOM = 1024,
};

static int g_bell = -1;
static uint32_t g_events = 0;
// A question stands where the write box was (see karsa_composer_asking).
static int g_asking = 0;
// The window's text view, once it is built.
static NSView *g_typing = nil;

static void ring(void) {
    if (g_bell < 0) return;
    // Non-blocking: when the socket is full the window is already about to wake.
    ssize_t n = write(g_bell, "c", 1);
    (void)n;
}

static void happened(uint32_t what) {
    g_events |= what;
    ring();
}

static NSColor *rgb(int value) {
    return [NSColor colorWithSRGBRed:((value >> 16) & 0xFF) / 255.0
                               green:((value >> 8) & 0xFF) / 255.0
                                blue:(value & 0xFF) / 255.0
                               alpha:1.0];
}

@interface KarsaTextView : NSTextView
@property(nonatomic, copy) NSString *placeholder;
@property(nonatomic, strong) NSDictionary *baseAttributes;
@end

@implementation KarsaTextView
// The app's own shortcuts, which Blood cannot see while this view has the keys.
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    if (event.type == NSEventTypeKeyDown && self.window.firstResponder == self) {
        NSEventModifierFlags held = event.modifierFlags
            & (NSEventModifierFlagCommand | NSEventModifierFlagShift | NSEventModifierFlagOption | NSEventModifierFlagControl);
        if (held == NSEventModifierFlagCommand) {
            NSString *key = [event charactersByApplyingModifiers:0].lowercaseString;
            uint32_t what = 0;
            if ([key isEqualToString:@"b"]) what = EV_SIDEBAR;
            else if ([key isEqualToString:@"n"]) what = EV_NEW;
            else if ([key isEqualToString:@"k"]) what = EV_SEARCH;
            else if ([key isEqualToString:@","]) what = EV_SETUP;
            if (what) {
                happened(what);
                return YES;
            }
        }
    }
    return [super performKeyEquivalent:event];
}

// However the text view got the keys (a click, the app), Blood's Tab order is moved to the box.
- (BOOL)becomeFirstResponder {
    BOOL taken = [super becomeFirstResponder];
    if (taken) happened(EV_KEYS);
    return taken;
}

- (void)drawRect:(NSRect)rect {
    [super drawRect:rect];
    if (self.string.length > 0 || self.hasMarkedText || self.placeholder.length == 0) return;
    NSMutableDictionary *quiet = [self.baseAttributes mutableCopy];
    quiet[NSForegroundColorAttributeName] = rgb(0x8C8C8C);
    NSRect line = NSMakeRect(self.textContainerInset.width, self.textContainerInset.height,
                             self.bounds.size.width - 2 * self.textContainerInset.width, 22);
    [self.placeholder drawInRect:line withAttributes:quiet];
}
@end

// Gives the keys back to Blood's view. NO when there is none to give them to.
static BOOL give_back(NSWindow *window) {
    for (NSView *view in window.contentView.subviews) {
        if ([NSStringFromClass(view.class) isEqualToString:@"UiMetalView"])
            return [window makeFirstResponder:view];
    }
    return NO;
}

@interface KarsaComposerDelegate : NSObject <NSTextViewDelegate>
@property(nonatomic, strong) NSUndoManager *undo;
@end

@implementation KarsaComposerDelegate
- (NSUndoManager *)undoManagerForTextView:(NSTextView *)view {
    return self.undo;
}

- (BOOL)textView:(NSTextView *)view doCommandBySelector:(SEL)selector {
    // An input method that is composing keeps its Enter and Esc.
    if (view.hasMarkedText) return NO;
    NSEvent *event = NSApp.currentEvent;
    if (selector == @selector(insertNewline:)) {
        if (event.modifierFlags & NSEventModifierFlagShift) {
            [view insertNewlineIgnoringFieldEditor:nil];
        } else if (!(event.type == NSEventTypeKeyDown && event.isARepeat)) {
            // A held Enter sends once.
            happened(EV_SUBMIT);
        }
        return YES;
    }
    // Tab and Shift+Tab leave the box: Blood takes the keys and then the same key press, so that its
    // own Tab order says where to. (Option+Tab still types a tab.)
    if (selector == @selector(insertTab:) || selector == @selector(insertBacktab:)) {
        if (event.type != NSEventTypeKeyDown) return NO;
        // Only when the keys really moved: else the press would come back here for ever.
        if (give_back(view.window)) [NSApp postEvent:event atStart:YES];
        return YES;
    }
    // The page keys scroll the conversation. So do the ends (Cmd+Up and Cmd+Down) when there are no
    // words; else they are the caret's.
    uint32_t scroll = 0;
    if (selector == @selector(scrollPageUp:)) scroll = EV_PAGE_UP;
    else if (selector == @selector(scrollPageDown:)) scroll = EV_PAGE_DOWN;
    else if (view.string.length == 0 && selector == @selector(moveToBeginningOfDocument:)) scroll = EV_TOP;
    else if (view.string.length == 0 && selector == @selector(moveToEndOfDocument:)) scroll = EV_BOTTOM;
    if (scroll) {
        happened(scroll);
        return YES;
    }
    BOOL escape = event.type == NSEventTypeKeyDown && event.keyCode == 53;
    if (selector == @selector(cancelOperation:) || (selector == @selector(complete:) && escape)) {
        // A held Esc counts once.
        if (!(escape && event.isARepeat)) happened(EV_ESCAPE);
        return YES;
    }
    return NO;
}

- (void)textDidChange:(NSNotification *)note {
    // The placeholder comes and goes with the first character.
    ((NSView *)note.object).needsDisplay = YES;
    ring();
}
@end

static NSScrollView *g_scroll;
static KarsaTextView *g_text;
static KarsaComposerDelegate *g_delegate;

static void build(void) {
    if (g_scroll) return;
    g_scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(0, 0, 200, 22)];
    g_text = [[KarsaTextView alloc] initWithFrame:NSMakeRect(0, 0, 200, 22)];
    g_text.minSize = NSMakeSize(0, 0);
    g_text.maxSize = NSMakeSize(CGFLOAT_MAX, CGFLOAT_MAX);
    g_text.verticallyResizable = YES;
    g_text.horizontallyResizable = NO;
    g_text.autoresizingMask = NSViewWidthSizable;
    // The height is read from the layout manager: take that text engine from the start.
    (void)g_text.layoutManager;
    g_text.textContainer.widthTracksTextView = YES;
    g_text.textContainer.lineFragmentPadding = 0;
    g_text.textContainerInset = NSMakeSize(8, 0);
    g_text.richText = NO;
    g_text.importsGraphics = NO;
    g_text.allowsUndo = YES;
    g_text.automaticQuoteSubstitutionEnabled = NO;
    g_text.automaticDashSubstitutionEnabled = NO;
    g_text.automaticTextReplacementEnabled = NO;
    g_text.automaticSpellingCorrectionEnabled = NO;
    g_text.continuousSpellCheckingEnabled = NO;

    NSMutableParagraphStyle *lines = [NSMutableParagraphStyle new];
    lines.minimumLineHeight = 22;
    lines.maximumLineHeight = 22;
    g_text.baseAttributes = @{
        NSFontAttributeName : [NSFont systemFontOfSize:14],
        NSForegroundColorAttributeName : rgb(0xEDEDED),
        NSParagraphStyleAttributeName : lines,
        NSBaselineOffsetAttributeName : @2.5,
    };
    g_text.defaultParagraphStyle = lines;
    g_text.typingAttributes = g_text.baseAttributes;
    g_text.insertionPointColor = rgb(0xEDEDED);
    // The box under it is this colour.
    g_text.drawsBackground = YES;
    g_text.backgroundColor = rgb(0x1F1F1F);

    g_delegate = [KarsaComposerDelegate new];
    g_delegate.undo = [NSUndoManager new];
    g_text.delegate = g_delegate;
    g_typing = g_text;

    g_scroll.documentView = g_text;
    g_scroll.hasVerticalScroller = YES;
    g_scroll.autohidesScrollers = YES;
    g_scroll.scrollerStyle = NSScrollerStyleOverlay;
    g_scroll.borderType = NSNoBorder;
    g_scroll.drawsBackground = YES;
    g_scroll.backgroundColor = rgb(0x1F1F1F);
    g_scroll.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    g_scroll.hidden = YES;
}

// Blood's key bindings cannot tell a key that is held from one pressed again, so a held Enter would
// allow the question that appears under it, and then the next one. Repeats of the keys that answer
// or stop are dropped where the app takes its events, before Blood reads them: Blood runs its own
// event loop, which NSEvent monitors do not see. The text view guards its own keys.
typedef NSEvent *(*NextEvent)(id, SEL, NSEventMask, NSDate *, NSRunLoopMode, BOOL);
static NextEvent g_next_event = NULL;

static BOOL held_answer(NSEvent *event) {
    if (event.type != NSEventTypeKeyDown || !event.isARepeat) return NO;
    if (g_typing && event.window.firstResponder == g_typing) return NO;
    unsigned short code = event.keyCode;
    if (code == 36 || code == 76 || code == 53) return YES;  // Return, keypad Enter, Esc
    if (!g_asking || event.charactersIgnoringModifiers.length != 1) return NO;
    // Digits pick an option of a question; elsewhere a held digit types as usual.
    unichar c = [event.charactersIgnoringModifiers characterAtIndex:0];
    return c >= '1' && c <= '9';
}

// The blank space of the frame Blood draws around the text view is part of the box: a click there
// puts the caret in the text, where Blood would take the keys and leave the typing nowhere. The
// margins stay inside that frame's padding, clear of every control (view_composer.blood, view_ask.blood).
static BOOL takes_click(NSEvent *event) {
    if (event.type != NSEventTypeLeftMouseDown) return NO;
    NSView *box = g_typing.enclosingScrollView;
    if (!box || box.hidden || !box.window || event.window != box.window) return NO;
    NSPoint at = [box.superview convertPoint:event.locationInWindow fromView:nil];
    NSRect text = box.frame;
    BOOL flipped = box.superview.isFlipped;
    CGFloat above = 12, below = 10;
    NSRect frame = NSMakeRect(text.origin.x - 8, text.origin.y - (flipped ? above : below),
                              text.size.width + 16, text.size.height + above + below);
    if (NSPointInRect(at, text) || !NSPointInRect(at, frame)) return NO;
    [box.window makeFirstResponder:g_typing];
    return YES;
}

static NSEvent *next_event(id app, SEL selector, NSEventMask mask, NSDate *until, NSRunLoopMode mode, BOOL dequeue) {
    for (;;) {
        NSEvent *event = g_next_event(app, selector, mask, until, mode, dequeue);
        if (!dequeue || !event || !(held_answer(event) || takes_click(event))) return event;
    }
}

static void guard_held_keys(void) {
    if (g_next_event) return;
    SEL selector = @selector(nextEventMatchingMask:untilDate:inMode:dequeue:);
    Method method = class_getInstanceMethod([NSApplication class], selector);
    if (!method) return;
    g_next_event = (NextEvent)method_getImplementation(method);
    method_setImplementation(method, (IMP)next_event);
}

// The run loop hears of a window that is covered, minimized or back at once.
static void watch_sight(void) {
    static BOOL watching = NO;
    if (watching) return;
    watching = YES;
    [[NSNotificationCenter defaultCenter] addObserverForName:NSWindowDidChangeOcclusionStateNotification
                                                      object:nil
                                                       queue:nil
                                                  usingBlock:^(NSNotification *note) {
                                                      ring();
                                                  }];
}

void karsa_composer_bell(int32_t fd) {
    g_bell = fd;
    guard_held_keys();
    watch_sight();
}

// 0: the window is minimized, or was on screen and no longer is. One never yet seen there may be one
// that AppKit has not settled, so it is not called hidden.
int32_t karsa_composer_seen(uint64_t host) {
    static BOOL was_seen = NO;
    @autoreleasepool {
        if (!host) return 1;
        NSWindow *window = (__bridge NSWindow *)blood_mac_nswindow(host);
        if (!window) return 1;
        if (window.isMiniaturized) return 0;
        if (window.occlusionState & NSWindowOcclusionStateVisible) {
            was_seen = YES;
            return 1;
        }
        return was_seen ? 0 : 1;
    }
}

void karsa_composer_asking(int32_t on) {
    g_asking = on;
}

// x, y, w, h are in window points with a top-left origin, as Blood lays them out. 0: no window.
int32_t karsa_composer_place(uint64_t host, float x, float y, float w, float h) {
    @autoreleasepool {
        NSWindow *window = (__bridge NSWindow *)blood_mac_nswindow(host);
        if (!window) return 0;
        build();
        NSView *root = window.contentView;
        BOOL flipped = root.isFlipped;
        NSRect frame = NSMakeRect(x, flipped ? y : root.bounds.size.height - y - h, w, h);
        if (g_scroll.superview != root) {
            [g_scroll removeFromSuperview];
            [root addSubview:g_scroll];  // above Blood's view
        }
        // While the window is resized it stays by the bottom edge, where the box is.
        g_scroll.autoresizingMask = NSViewMinXMargin | NSViewMaxXMargin | (flipped ? NSViewMinYMargin : 0);
        if (!NSEqualRects(g_scroll.frame, frame)) {
            g_scroll.frame = frame;
            [g_scroll tile];
            NSSize inside = g_scroll.contentSize;
            // A click anywhere in the slot puts the caret in the text.
            g_text.minSize = NSMakeSize(0, inside.height);
            [g_text setFrameSize:NSMakeSize(inside.width, MAX(inside.height, g_text.frame.size.height))];
            [g_text sizeToFit];
        }
        g_scroll.hidden = NO;
        return 1;
    }
}

// Out of sight; the keys go back to Blood.
void karsa_composer_hide(uint64_t host) {
    @autoreleasepool {
        if (!g_scroll || g_scroll.hidden) return;
        NSWindow *window = (__bridge NSWindow *)blood_mac_nswindow(host);
        g_scroll.hidden = YES;
        if (!window) return;
        id first = window.firstResponder;
        if (first != g_text && first != window) return;
        (void)give_back(window);
    }
}

void karsa_composer_focus(void) {
    @autoreleasepool {
        if (!g_scroll || g_scroll.hidden || !g_scroll.window) return;
        [g_scroll.window makeFirstResponder:g_text];
    }
}

// Replaces the text (another session's draft, or what the app changed), the caret at its end.
void karsa_composer_set_text(const uint8_t *bytes, uint64_t len) {
    @autoreleasepool {
        build();
        NSString *text = [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
        if (!text) text = @"";
        if (g_text.hasMarkedText) [g_text unmarkText];
        NSAttributedString *styled = [[NSAttributedString alloc] initWithString:text attributes:g_text.baseAttributes];
        [g_text.textStorage setAttributedString:styled];
        g_text.typingAttributes = g_text.baseAttributes;
        g_text.selectedRange = NSMakeRange(g_text.string.length, 0);
        // Undo must not bring back another session's words.
        [g_delegate.undo removeAllActions];
        [g_text sizeToFit];
        [g_text scrollRangeToVisible:g_text.selectedRange];
        g_text.needsDisplay = YES;
    }
}

// The length of the text in bytes; the text itself is copied when `out` holds all of it.
uint64_t karsa_composer_text(uint8_t *out, uint64_t cap) {
    @autoreleasepool {
        if (!g_text) return 0;
        NSData *data = [g_text.string dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:YES];
        if (data.length <= cap && data.length) memcpy(out, data.bytes, data.length);
        return data.length;
    }
}

void karsa_composer_placeholder(const uint8_t *bytes, uint64_t len) {
    @autoreleasepool {
        build();
        NSString *text = [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
        g_text.placeholder = text ?: @"";
        g_text.accessibilityLabel = g_text.placeholder;
        g_text.needsDisplay = YES;
    }
}

// What happened since the last call.
uint32_t karsa_composer_events(void) {
    uint32_t events = g_events;
    g_events = 0;
    return events;
}

// How tall the text is at the view's width.
float karsa_composer_height(void) {
    @autoreleasepool {
        if (!g_text) return 0;
        NSLayoutManager *layout = g_text.layoutManager;
        [layout ensureLayoutForTextContainer:g_text.textContainer];
        return (float)[layout usedRectForTextContainer:g_text.textContainer].size.height;
    }
}
