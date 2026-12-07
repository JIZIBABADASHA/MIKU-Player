// miku-nowplaying: puts MIKU in macOS's Now Playing (Control Center, the menu bar's 正在播放, the lock screen) and
// passes its buttons, the keyboard's ⏯ ⏭ ⏮ keys and a Bluetooth headset's buttons back to MIKU. macOS sends those to
// the app that is "now playing" without any permission; Electron has no API for it, and MIKU's own audio plays in its
// own helpers, not in a page, so Chromium never registers MIKU there.
//
// stdin, one JSON object per line:
//   {"title","artist","album","duration","pos","playing"}   what plays (sent when it changes, not every tick)
//   {"art":"<base64 JPEG/PNG>"}                                 the cover of what plays ("" removes it)
//   {"clear":true}                                              nothing loaded
// stdout, one line per command: {"action":"play"|"pause"|"toggle"|"nexttrack"|"previoustrack"|"seekto","pos":s}
// It exits when stdin closes (MIKU quit or crashed).
#import <AppKit/AppKit.h>
#import <MediaPlayer/MediaPlayer.h>
#include <stdio.h>

static void send(NSDictionary *m) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:m options:0 error:nil];
    if (!d) return;
    fwrite(d.bytes, 1, d.length, stdout); fputc('\n', stdout); fflush(stdout);
}

static NSMutableDictionary *info;

static void apply(NSDictionary *m) {
    MPNowPlayingInfoCenter *c = [MPNowPlayingInfoCenter defaultCenter];
    if ([m[@"clear"] boolValue]) { info = nil; c.nowPlayingInfo = nil; c.playbackState = MPNowPlayingPlaybackStateStopped; return; }
    if (!info) info = [NSMutableDictionary dictionary];
    id art = m[@"art"];
    if ([art isKindOfClass:NSString.class]) {
        NSData *bytes = [(NSString *)art length] ? [[NSData alloc] initWithBase64EncodedString:art options:0] : nil;
        NSImage *img = bytes ? [[NSImage alloc] initWithData:bytes] : nil;
        if (img) {
            info[MPMediaItemPropertyArtwork] = [[MPMediaItemArtwork alloc] initWithBoundsSize:img.size
                requestHandler:^NSImage *(CGSize) { return img; }];
        } else [info removeObjectForKey:MPMediaItemPropertyArtwork];
    }
    NSString *title = m[@"title"];
    if ([title isKindOfClass:NSString.class]) {
        info[MPMediaItemPropertyTitle] = title;
        info[MPMediaItemPropertyArtist] = [m[@"artist"] isKindOfClass:NSString.class] ? m[@"artist"] : @"";
        info[MPMediaItemPropertyAlbumTitle] = [m[@"album"] isKindOfClass:NSString.class] ? m[@"album"] : @"";
        info[MPNowPlayingInfoPropertyMediaType] = @(MPNowPlayingInfoMediaTypeAudio);
    }
    if (m[@"duration"]) info[MPMediaItemPropertyPlaybackDuration] = @([m[@"duration"] doubleValue]);
    if (m[@"pos"]) info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = @([m[@"pos"] doubleValue]);
    if (m[@"playing"]) {
        BOOL playing = [m[@"playing"] boolValue];
        info[MPNowPlayingInfoPropertyPlaybackRate] = @(playing ? 1.0 : 0.0);
        c.playbackState = playing ? MPNowPlayingPlaybackStatePlaying : MPNowPlayingPlaybackStatePaused;
    }
    c.nowPlayingInfo = info;
}

int main() {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);
        // Control Center takes the name and icon from Launch Services, which knows a helper inside MIKU.app only once
        // it is registered (starting its executable does not register it)
        NSBundle *me = NSBundle.mainBundle;
        if (me.bundleIdentifier) LSRegisterURL((__bridge CFURLRef)me.bundleURL, false);
        MPRemoteCommandCenter *rc = [MPRemoteCommandCenter sharedCommandCenter];
        void (^on)(MPRemoteCommand *, NSString *) = ^(MPRemoteCommand *cmd, NSString *action) {
            cmd.enabled = YES;
            [cmd addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *) {
                send(@{ @"action": action }); return MPRemoteCommandHandlerStatusSuccess;
            }];
        };
        on(rc.playCommand, @"play");
        on(rc.pauseCommand, @"pause");
        on(rc.togglePlayPauseCommand, @"toggle");
        on(rc.nextTrackCommand, @"nexttrack");
        on(rc.previousTrackCommand, @"previoustrack");
        rc.changePlaybackPositionCommand.enabled = YES;
        [rc.changePlaybackPositionCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *e) {
            send(@{ @"action": @"seekto", @"pos": @(((MPChangePlaybackPositionCommandEvent *)e).positionTime) });
            return MPRemoteCommandHandlerStatusSuccess;
        }];
        // stdin is read on its own thread; what it says is applied on the main thread, where the run loop that
        // delivers the commands above runs
        [NSThread detachNewThreadWithBlock:^{
            char *line = NULL; size_t cap = 0; ssize_t n;
            while ((n = getline(&line, &cap, stdin)) > 0) {
                NSData *d = [NSData dataWithBytes:line length:(NSUInteger)n];
                id m = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
                if (![m isKindOfClass:NSDictionary.class]) continue;
                dispatch_async(dispatch_get_main_queue(), ^{ apply(m); });
            }
            exit(0);
        }];
        CFRunLoopRun();
    }
    return 0;
}
