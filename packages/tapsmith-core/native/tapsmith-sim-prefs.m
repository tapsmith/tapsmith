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
// If it exits without a reply, the request was not answered.
// Do not export a domain whose file exists but is not a dictionary: unlike
// `defaults`, these calls have cfprefsd delete such a file. (Delete does too.)
// The first line out is {"ready":true,"pid":<pid>}: the daemon kills that
// process if it stops answering. It exits when stdin closes, so it does not
// outlive the daemon, and removes its own binary then, which it needs until
// the end and a killed daemon cannot remove.
//
// Each request is answered by a process of its own, as with `defaults`,
// because CFPreferences keeps state per process that can go stale for good.
// Writing to a domain of 4 MiB or more, for one, or some errors from cfprefsd,
// put it in "direct mode": it works on the file itself from then on, and no
// longer sees what the app writes. It also goes on holding changes that
// cfprefsd refused. So the helper itself never calls CFPreferences. It keeps
// a few children started and waiting, so a request does not wait for a launch.

#import <Foundation/Foundation.h>
#include <errno.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

// Private, but `defaults` makes this call too: see answerOneRequest().
extern void _CFPrefsSetSynchronizeIsSynchronous(Boolean synchronous) __attribute__((weak_import));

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

static NSDictionary *deleteDomain(NSString *domain) {
    synchronize(domain);
    NSArray *keys = values(domain).allKeys;
    if (keys.count == 0) return @{@"ok" : @YES};
    CFPreferencesSetMultiple(NULL, (__bridge CFArrayRef)keys, (__bridge CFStringRef)domain,
                             kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (!synchronize(domain)) return failure(@"cfprefsd did not take the delete");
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
    if (!synchronize(domain)) return failure(@"cfprefsd did not take the import");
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

/// A child: answers the one request on its stdin. It ends with the helper, so
/// a request the daemon has given up on is not carried out later.
static int answerOneRequest(pid_t helper) {
    dispatch_source_t ended = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_PROC, (uintptr_t)helper, DISPATCH_PROC_EXIT,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
    dispatch_source_set_event_handler(ended, ^{
        _exit(EXIT_FAILURE);
    });
    dispatch_resume(ended);
    if (getppid() != helper) return EXIT_FAILURE;

    // In direct mode, CFPreferencesSynchronize otherwise returns before the
    // file is written, and the write is lost when this process exits.
    if (_CFPrefsSetSynchronizeIsSynchronous) _CFPrefsSetSynchronizeIsSynchronous(true);

    char *line = NULL;
    size_t capacity = 0;
    ssize_t length = getline(&line, &capacity, stdin);
    if (length <= 0) return EXIT_FAILURE;
    @autoreleasepool {
        NSDictionary *answer;
        @try {
            answer = handle([NSData dataWithBytes:line length:(NSUInteger)length]);
        } @catch (NSException *e) {
            answer = failure(e.reason ?: e.name);
        }
        reply(answer);
    }
    return EXIT_SUCCESS;
}

typedef struct {
    pid_t pid;
    FILE *requests;
} Child;

/// Start a child that waits for a request and writes its reply to our stdout.
static BOOL startChild(const char *binary, Child *child) {
    int ends[2];
    if (pipe(ends) != 0) return NO;
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_adddup2(&actions, ends[0], STDIN_FILENO);
    posix_spawnattr_t attributes;
    posix_spawnattr_init(&attributes);
    // No descriptor but the standard three: a child holding the write end of
    // another's pipe would keep that one from seeing it close.
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_CLOEXEC_DEFAULT);
    posix_spawn_file_actions_addinherit_np(&actions, STDOUT_FILENO);
    posix_spawn_file_actions_addinherit_np(&actions, STDERR_FILENO);
    char helper[16];
    snprintf(helper, sizeof helper, "%d", getpid());
    char *arguments[] = {(char *)binary, helper, NULL};
    int error = posix_spawn(&child->pid, binary, &actions, &attributes, arguments, environ);
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    close(ends[0]);
    if (error != 0) {
        close(ends[1]);
        fprintf(stderr, "could not start a child: %s\n", strerror(error));
        return NO;
    }
    child->requests = fdopen(ends[1], "w");
    return child->requests != NULL;
}

/// Children kept waiting. A restore loads an app's few domains in a row, and
/// starting a child takes longer than answering.
enum { WAITING = 3 };

/// Pass each request to a waiting child, one at a time, until stdin closes.
/// Returns early if a request went unanswered: the daemon starts another
/// helper and repeats it.
static int serve(const char *binary) {
    Child waiting[WAITING];
    for (int i = 0; i < WAITING; i++) {
        if (!startChild(binary, &waiting[i])) return EXIT_FAILURE;
    }
    printf("{\"ready\":true,\"pid\":%d}\n", getpid());
    fflush(stdout);

    char *line = NULL;
    size_t capacity = 0;
    ssize_t length;
    for (int turn = 0; (length = getline(&line, &capacity, stdin)) > 0; turn = (turn + 1) % WAITING) {
        Child child = waiting[turn];
        fwrite(line, 1, (size_t)length, child.requests);
        fclose(child.requests);
        BOOL replaced = startChild(binary, &waiting[turn]);
        int status;
        while (waitpid(child.pid, &status, 0) < 0) {
            if (errno != EINTR) return EXIT_FAILURE;
        }
        if (status != 0 || !replaced) return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}

int main(int argc, char **argv) {
    if (argc > 1) return answerOneRequest(atoi(argv[1]));
    char binary[PATH_MAX];
    uint32_t size = sizeof binary;
    if (_NSGetExecutablePath(binary, &size) != 0) return EXIT_FAILURE;
    signal(SIGPIPE, SIG_IGN); // a child that died is noticed when waited for
    int status = serve(binary);
    unlink(binary);
    return status;
}
