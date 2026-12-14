// When the daemon launches the runner itself (`simctl launch`, PILOT-1640)
// instead of through xcodebuild, nothing sends the runner to the background,
// and XCTest's UI-testing set-up waits for that before the test starts: about
// 1.5 s on iOS 26, 12 s or more on iOS 27. xcodebuild's test session does it
// within a fraction of a second. Here the runner backgrounds itself shortly
// after launch, so the set-up goes on as it does under xcodebuild.
//
// Only with TAPSMITH_DIRECT_LAUNCH=1 (set by the daemon for a direct launch):
// a runner started by xcodebuild is left exactly as it was.
//
// The idea of suspending a directly launched runner comes from
// mobile-next/devicekit-ios (RunnerBackgrounding); this is our own code.

#import <UIKit/UIKit.h>

static NSString *const TapsmithDirectLaunchKey = @"TAPSMITH_DIRECT_LAUNCH";

/// Delay before the runner suspends itself: long enough for UIKit to have
/// finished launching it (a suspend before that is lost), short against the
/// set-up's own wait.
static const int64_t TapsmithSuspendDelayMs = 100;

/// How often, and how many times, to look again when the first suspend did
/// not take (a busy simulator still finishing the launch).
static const int64_t TapsmithSuspendRetryMs = 500;
static const int TapsmithSuspendAttempts = 6;

static void TapsmithSuspendIfInForeground(int attemptsLeft) {
    UIApplication *application = UIApplication.sharedApplication;
    if (application == nil || application.applicationState == UIApplicationStateBackground) {
        return;
    }
    SEL suspend = NSSelectorFromString(@"suspend");
    if (![application respondsToSelector:suspend]) {
        NSLog(@"[TapsmithAgent] Direct launch: UIApplication cannot suspend; waiting for XCTest to background the runner");
        return;
    }
    NSLog(@"[TapsmithAgent] Direct launch: backgrounding the runner");
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
    [application performSelector:suspend];
#pragma clang diagnostic pop
    if (attemptsLeft > 1) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, TapsmithSuspendRetryMs * NSEC_PER_MSEC),
                       dispatch_get_main_queue(), ^{
            TapsmithSuspendIfInForeground(attemptsLeft - 1);
        });
    }
}

__attribute__((constructor)) static void TapsmithDirectLaunchBackgrounding(void) {
    if (![NSProcessInfo.processInfo.environment[TapsmithDirectLaunchKey] isEqualToString:@"1"]) {
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, TapsmithSuspendDelayMs * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
        TapsmithSuspendIfInForeground(TapsmithSuspendAttempts);
    });
}
