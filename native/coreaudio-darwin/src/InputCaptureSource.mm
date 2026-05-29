// InputCaptureSource.mm — which process is currently capturing the mic.
//
// The mic-activity monitor (MicMonitor.mm) only knows the default-input device
// is in use *somewhere* (kAudioDevicePropertyDeviceIsRunningSomewhere) — it has
// no process attribution. To label the meeting-detection notification
// ("Recording detected on Zoom / Chrome / …") we need the capturing app.
//
// macOS 14.2+ exposes Core Audio *process objects* — one AudioObjectID per
// process doing audio — with public properties for PID, bundle id, and whether
// the process is capturing input. No Core Audio tap is opened, so it's
// side-effect-free.
//
// Picking the right process needs care (learned from real logs):
//   * System daemons hold input streams continuously — com.apple.CoreSpeech
//     (Siri / dictation) is always present and has no NSRunningApplication.
//     We DENYLIST those.
//   * Browsers capture the mic in a *helper* process (com.google.Chrome.helper)
//     that has no NSRunningApplication either. We map helper bundle ids to the
//     parent (com.google.Chrome) and resolve the parent's name.
//   * Native apps (Zoom = us.zoom.xos) capture in their main process and show
//     up as a regular Dock app — preferred when present.
//
// Ranking: regular Dock app > menu-bar accessory > anything else with a bundle
// id. Returns the best non-denylisted candidate, or null (older macOS, no
// audio-capture grant, only daemons capturing) → renderer shows a generic
// "Recording detected".

#include <napi.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#include <unistd.h>
#include <vector>
#include <string>

namespace {

// System audio/speech daemons that hold input streams but are never the
// meeting app the user cares about.
bool IsDenylisted(const std::string &bundleId) {
  static const char *kDeny[] = {
      "com.apple.CoreSpeech",
      "com.apple.coreaudiod",
      "com.apple.assistantd",
      "com.apple.Siri",
      "com.apple.audio.AudioComponentRegistrar",
  };
  for (const char *d : kDeny) {
    if (bundleId == d) return true;
  }
  return false;
}

// Strip a helper suffix to the parent app bundle id so the capturing helper
// resolves to the app the user recognizes:
//   com.google.Chrome.helper           → com.google.Chrome
//   com.google.Chrome.helper.plugin    → com.google.Chrome
//   com.microsoft.edgemac.helper       → com.microsoft.edgemac
std::string ParentBundle(const std::string &bundleId) {
  const size_t pos = bundleId.find(".helper");
  if (pos != std::string::npos) return bundleId.substr(0, pos);
  return bundleId;
}

struct Candidate {
  pid_t pid = 0;
  std::string bundleId;  // normalized to the parent app
  std::string name;      // best-effort friendly name ("" if unknown)
  int score = 0;         // higher = more likely the real meeting app
};

}  // namespace

// inputCaptureSource() — returns { pid, bundleId, name } for the most likely
// meeting app currently capturing the mic, or null. Never throws.
static Napi::Value InputCaptureSource(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();
  if (@available(macOS 14.2, *)) {
    @try {
      AudioObjectPropertyAddress listAddr = {
          kAudioHardwarePropertyProcessObjectList,
          kAudioObjectPropertyScopeGlobal,
          kAudioObjectPropertyElementMain,
      };
      UInt32 dataSize = 0;
      if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddr, 0, NULL,
                                         &dataSize) != noErr ||
          dataSize == 0) {
        return env.Null();
      }
      const UInt32 count = dataSize / sizeof(AudioObjectID);
      std::vector<AudioObjectID> objs(count);
      if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize,
                                     objs.data()) != noErr) {
        return env.Null();
      }

      const pid_t selfPid = getpid();
      Candidate best;
      bool haveBest = false;

      for (AudioObjectID obj : objs) {
        // Is this process capturing input right now?
        AudioObjectPropertyAddress runAddr = {
            kAudioProcessPropertyIsRunningInput,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain,
        };
        UInt32 running = 0;
        UInt32 sz = sizeof(running);
        if (AudioObjectGetPropertyData(obj, &runAddr, 0, NULL, &sz, &running) != noErr) continue;
        if (!running) continue;

        // PID — skip ourselves.
        AudioObjectPropertyAddress pidAddr = {
            kAudioProcessPropertyPID,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain,
        };
        pid_t pid = 0;
        sz = sizeof(pid);
        if (AudioObjectGetPropertyData(obj, &pidAddr, 0, NULL, &sz, &pid) != noErr) continue;
        if (pid == selfPid) continue;

        // Bundle id (CFString property → caller owns the +1 reference).
        std::string rawBundle;
        AudioObjectPropertyAddress bidAddr = {
            kAudioProcessPropertyBundleID,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain,
        };
        CFStringRef cfBundle = NULL;
        sz = sizeof(cfBundle);
        if (AudioObjectGetPropertyData(obj, &bidAddr, 0, NULL, &sz, &cfBundle) == noErr &&
            cfBundle) {
          const char *c = [(__bridge NSString *)cfBundle UTF8String];
          if (c) rawBundle = c;
          CFRelease(cfBundle);
        }

        NSRunningApplication *app =
            [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (rawBundle.empty() && app && app.bundleIdentifier) {
          const char *b = [app.bundleIdentifier UTF8String];
          if (b) rawBundle = b;
        }
        if (rawBundle.empty()) continue;                 // nothing to attribute
        if (IsDenylisted(rawBundle)) continue;           // CoreSpeech & friends

        const std::string parentBundle = ParentBundle(rawBundle);

        // Friendly name: the capturing process itself (Zoom), else the parent
        // app the helper belongs to (Chrome's main process).
        std::string name;
        if (app && app.localizedName) {
          const char *n = [app.localizedName UTF8String];
          if (n) name = n;
        }
        if (name.empty()) {
          NSString *pb = [NSString stringWithUTF8String:parentBundle.c_str()];
          NSArray<NSRunningApplication *> *parents =
              pb ? [NSRunningApplication runningApplicationsWithBundleIdentifier:pb] : nil;
          NSRunningApplication *parentApp = parents.firstObject;
          if (parentApp && parentApp.localizedName) {
            const char *n = [parentApp.localizedName UTF8String];
            if (n) name = n;
          }
        }

        // Rank: prefer a real Dock app; fall back to menu-bar accessories, then
        // anything else that at least has a bundle id (helpers).
        int score = 1;
        if (app) {
          if (app.activationPolicy == NSApplicationActivationPolicyRegular) score = 3;
          else if (app.activationPolicy == NSApplicationActivationPolicyAccessory) score = 2;
        }

        if (!haveBest || score > best.score) {
          best = Candidate{pid, parentBundle, name, score};
          haveBest = true;
        }
      }

      if (!haveBest) return env.Null();

      Napi::Object out = Napi::Object::New(env);
      out.Set("pid", Napi::Number::New(env, best.pid));
      out.Set("bundleId",
              best.bundleId.empty() ? env.Null() : Napi::Value(Napi::String::New(env, best.bundleId)));
      out.Set("name", best.name.empty() ? env.Null() : Napi::Value(Napi::String::New(env, best.name)));
      return out;
    } @catch (NSException *e) {
      return env.Null();
    }
  }
  return env.Null();
}

Napi::Object InitInputCaptureSource(Napi::Env env, Napi::Object exports) {
  exports.Set("inputCaptureSource", Napi::Function::New(env, InputCaptureSource));
  return exports;
}
