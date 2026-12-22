#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>

typedef void (*BoardsStrCallback)(const char *value);

static BoardsStrCallback g_token_cb = NULL;
static BoardsStrCallback g_error_cb = NULL;
static BoardsStrCallback g_tap_cb = NULL;
static BOOL g_hooks_installed = NO;

static void boards_emit_token(NSData *deviceToken) {
    if (!g_token_cb || !deviceToken) return;
    const unsigned char *bytes = (const unsigned char *)[deviceToken bytes];
    NSUInteger len = [deviceToken length];
    NSMutableString *hex = [NSMutableString stringWithCapacity:len * 2];
    for (NSUInteger i = 0; i < len; i++) {
        [hex appendFormat:@"%02x", bytes[i]];
    }
    g_token_cb([hex UTF8String]);
}

static void boards_emit_error(NSError *error) {
    if (!g_error_cb) return;
    NSString *msg = error ? [error localizedDescription] : @"Unknown APNs error";
    g_error_cb([msg UTF8String]);
}

@interface BoardsNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation BoardsNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    if (@available(macOS 11.0, *)) {
        completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound | UNNotificationPresentationOptionBadge);
    } else {
        completionHandler(UNNotificationPresentationOptionSound | UNNotificationPresentationOptionBadge);
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    NSDictionary *userInfo = response.notification.request.content.userInfo;
    id pingId = userInfo[@"pingId"];
    if ([pingId isKindOfClass:[NSString class]] && g_tap_cb) {
        g_tap_cb([(NSString *)pingId UTF8String]);
    } else if (g_tap_cb) {
        g_tap_cb("");
    }
    [[NSApplication sharedApplication] activateIgnoringOtherApps:YES];
    completionHandler();
}

@end

static BoardsNotificationDelegate *g_notif_delegate = nil;

static void boards_did_register(id self, SEL _cmd, NSApplication *app, NSData *token) {
    (void)self;
    (void)_cmd;
    (void)app;
    boards_emit_token(token);
}

static void boards_did_fail(id self, SEL _cmd, NSApplication *app, NSError *error) {
    (void)self;
    (void)_cmd;
    (void)app;
    boards_emit_error(error);
}

// Safely attach APNs callbacks onto Tauri's existing NSApplicationDelegate class.
static void boards_install_app_delegate_hooks(void) {
    if (g_hooks_installed) return;
    id delegate = [[NSApplication sharedApplication] delegate];
    if (!delegate) return;
    Class cls = [delegate class];

    SEL regSel = @selector(application:didRegisterForRemoteNotificationsWithDeviceToken:);
    class_replaceMethod(cls, regSel, (IMP)boards_did_register, "v@:@@");

    SEL failSel = @selector(application:didFailToRegisterForRemoteNotificationsWithError:);
    class_replaceMethod(cls, failSel, (IMP)boards_did_fail, "v@:@@");

    g_hooks_installed = YES;
}

void boards_macos_set_dock_badge(const char *label) {
    NSString *str = label ? [NSString stringWithUTF8String:label] : @"";
    dispatch_async(dispatch_get_main_queue(), ^{
        [[[NSApplication sharedApplication] dockTile] setBadgeLabel:str];
    });
}

void boards_macos_register_apns(BoardsStrCallback token_cb, BoardsStrCallback error_cb, BoardsStrCallback tap_cb) {
    g_token_cb = token_cb;
    g_error_cb = error_cb;
    g_tap_cb = tap_cb;

    dispatch_async(dispatch_get_main_queue(), ^{
        boards_install_app_delegate_hooks();

        // UNUserNotificationCenter requires a real .app bundle; skip gracefully in raw cargo debug runs.
        if ([[[NSBundle mainBundle] bundlePath] hasSuffix:@".app"]) {
            if (!g_notif_delegate) {
                g_notif_delegate = [[BoardsNotificationDelegate alloc] init];
            }
            UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
            center.delegate = g_notif_delegate;

            UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
            [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
                if (error) {
                    boards_emit_error(error);
                    return;
                }
                if (!granted) {
                    if (g_error_cb) g_error_cb("macOS notification permission denied");
                    return;
                }
                dispatch_async(dispatch_get_main_queue(), ^{
                    [[NSApplication sharedApplication] registerForRemoteNotifications];
                });
            }];
        } else {
            if (g_error_cb) {
                g_error_cb("Run the signed Boards.app bundle to enable native macOS APNs (using background poll fallback in dev)");
            }
        }
    });
}
