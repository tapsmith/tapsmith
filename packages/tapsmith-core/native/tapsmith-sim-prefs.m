// tapsmith-sim-prefs.m — reads and writes apps' UserDefaults domains from
// inside an iOS simulator.
//
// The daemon embeds this binary and keeps one copy running per simulator
// (`xcrun simctl spawn <udid> <path>`, see src/ios/prefs_helper.rs), so
// clearing, saving and restoring UserDefaults does not start a `simctl spawn
// defaults` process per domain. It makes the same CFPreferences calls as
// `defaults` does for a domain addressed by path, so both reach the entry of
// the simulator's cfprefsd that the app itself reads.
//
// Protocol: one JSON object per line on stdin, one per line back, in order.
//   → {"op":"delete","domain":"<path without .plist>"}   ← {"ok":true}
//   → {"op":"import","domain":"<path>","plist":"<file>"} ← {"ok":true}
//   → {"op":"export","domain":"<path>"}                  ← {"ok":true,"plist":"<base64 XML plist>"}
//   any failure                                          ← {"ok":false,"error":"<why>"}
// Do not export a domain whose file exists but is not a dictionary: unlike
// `defaults`, these calls have cfprefsd delete such a file. (Delete does too.)
// The first line out is {"ready":true,"pid":<pid>}: the daemon kills that
// process if it stops answering. It exits when stdin closes, so it does not
// outlive the daemon.

#import <Foundation/Foundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void reply(NSDictionary *message) {
    NSData *line = [NSJSONSerialization dataWithJSONObject:message options:0 error:nil];
    fwrite(line.bytes, 1, line.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static NSDictionary *failure(NSString *why) {
    return @{@"ok" : @NO, @"error" : why};
}

/// Every value of the domain, or an empty dictionary.
static NSDictionary *values(NSString *domain) {
    CFDictionaryRef held = CFPreferencesCopyMultiple(
        NULL, (__bridge CFStringRef)domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    return held ? CFBridgingRelease(held) : @{};
}

static BOOL synchronize(NSString *domain) {
    return CFPreferencesSynchronize(
        (__bridge CFStringRef)domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
}

/// Set when `cfprefsd` did not take a change. This process still holds it, and
/// would answer from it: a repeated delete would find nothing left to do, and
/// an export would miss values. So the process ends once it has replied, and
/// the daemon starts another.
static BOOL holdsRefusedChange = NO;

static NSDictionary *refusedChange(NSString *why) {
    holdsRefusedChange = YES;
    return failure(why);
}

static NSDictionary *deleteDomain(NSString *domain) {
    synchronize(domain);
    NSArray *keys = values(domain).allKeys;
    if (keys.count == 0) return @{@"ok" : @YES};
    CFPreferencesSetMultiple(NULL, (__bridge CFArrayRef)keys, (__bridge CFStringRef)domain,
                             kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (!synchronize(domain)) return refusedChange(@"cfprefsd did not take the delete");
    return @{@"ok" : @YES};
}

static NSDictionary *importDomain(NSString *domain, NSString *path) {
    NSError *error = nil;
    NSData *data = [NSData dataWithContentsOfFile:path options:0 error:&error];
    if (!data) return failure(error.localizedDescription ?: @"could not read the plist");
    id plist = [NSPropertyListSerialization propertyListWithData:data options:0 format:NULL error:&error];
    if (!plist) return failure(error.localizedDescription ?: @"could not parse the plist");
    if (![plist isKindOfClass:NSDictionary.class]) return failure(@"the plist is not a dictionary");
    CFPreferencesSetMultiple((__bridge CFDictionaryRef)plist, NULL, (__bridge CFStringRef)domain,
                             kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (!synchronize(domain)) return refusedChange(@"cfprefsd did not take the import");
    return @{@"ok" : @YES};
}

static NSDictionary *exportDomain(NSString *domain) {
    synchronize(domain);
    NSError *error = nil;
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:values(domain)
                                                              format:NSPropertyListXMLFormat_v1_0
                                                             options:0
                                                               error:&error];
    if (!data) return failure(error.localizedDescription ?: @"could not encode the values");
    return @{@"ok" : @YES, @"plist" : [data base64EncodedStringWithOptions:0]};
}

static NSDictionary *handle(NSData *line) {
    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
    if (![request isKindOfClass:NSDictionary.class]) return failure(@"not a JSON object");
    NSString *op = request[@"op"], *domain = request[@"domain"], *plist = request[@"plist"];
    if (![domain isKindOfClass:NSString.class]) return failure(@"no domain");
    if ([op isEqual:@"delete"]) return deleteDomain(domain);
    if ([op isEqual:@"export"]) return exportDomain(domain);
    if ([op isEqual:@"import"] && [plist isKindOfClass:NSString.class]) return importDomain(domain, plist);
    return failure(@"unknown request");
}

int main(void) {
    reply(@{@"ready" : @YES, @"pid" : @(getpid())});
    char *line = NULL;
    size_t capacity = 0;
    ssize_t length;
    while (!holdsRefusedChange && (length = getline(&line, &capacity, stdin)) > 0) {
        @autoreleasepool {
            NSDictionary *answer;
            @try {
                answer = handle([NSData dataWithBytes:line length:(NSUInteger)length]);
            } @catch (NSException *e) {
                answer = failure(e.reason ?: e.name);
            }
            reply(answer);
        }
    }
    free(line);
    return 0;
}
