// InputCaptureSource.mm — which process(es) are currently capturing the mic.
//
// The mic-activity monitor (MicMonitor.mm) only knows the default-input device
// is in use *somewhere* (kAudioDevicePropertyDeviceIsRunningSomewhere) — it has
// no process attribution. Two consumers need per-process detail:
//   * inputCaptureSource()  — the single best candidate, to label the
//     meeting-detection notification ("Recording detected on Zoom / Chrome").
//   * inputCaptureSources() — the full list, so the meeting auto-stop watcher
//     can tell when the SPECIFIC detected app releases the mic even while
//     TwinMind itself is still capturing (the device-level flag can't, since
//     our own audio-process keeps it `true`). See MeetingAutoStopController.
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
// Ranking (for the single-best picker): regular Dock app > menu-bar accessory >
// anything else with a bundle id. Returns the best non-denylisted candidate, or
// null (older macOS, no audio-capture grant, only daemons capturing) → renderer
// shows a generic "Recording detected".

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

// Enumerate every non-self, non-denylisted process currently capturing input.
// Returns false when the Core Audio process-object API is unavailable (macOS
// < 14.2) or the query failed outright — the caller MUST treat that as "can't
// determine" (distinct from "supported but nobody capturing", which is an empty
// `out`). On true, `out` holds zero or more candidates.
bool CollectCaptureCandidates(std::vector<Candidate> &out) {
  out.clear();
  if (@available(macOS 14.2, *)) {
    @try {
      AudioObjectPropertyAddress listAddr = {
          kAudioHardwarePropertyProcessObjectList,
          kAudioObjectPropertyScopeGlobal,
          kAudioObjectPropertyElementMain,
      };
      UInt32 dataSize = 0;
      if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddr, 0, NULL,
                                         &dataSize) != noErr) {
        return false;
      }
      if (dataSize == 0) return true;  // API works; nobody capturing.
      const UInt32 count = dataSize / sizeof(AudioObjectID);
      std::vector<AudioObjectID> objs(count);
      if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize,
                                     objs.data()) != noErr) {
        return false;
      }

      const pid_t selfPid = getpid();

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

        // PID — skip ourselves (the main process). NOTE: TwinMind's actual mic
        // capture runs in a separate audio utility-process, so it is NOT
        // filtered here. That's fine for the auto-stop membership test (we match
        // the detected app's bundle id, never ours), and for the single-best
        // picker our own helper just becomes one more ranked candidate.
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

        out.push_back(Candidate{pid, parentBundle, name, score});
      }
      return true;
    } @catch (NSException *e) {
      return false;
    }
  }
  return false;  // < macOS 14.2: process-object API unavailable.
}

// Build the JS { pid, bundleId, name } object for one candidate.
Napi::Object CandidateToObject(Napi::Env env, const Candidate &c) {
  Napi::Object out = Napi::Object::New(env);
  out.Set("pid", Napi::Number::New(env, c.pid));
  out.Set("bundleId",
          c.bundleId.empty() ? env.Null() : Napi::Value(Napi::String::New(env, c.bundleId)));
  out.Set("name", c.name.empty() ? env.Null() : Napi::Value(Napi::String::New(env, c.name)));
  return out;
}

}  // namespace

// inputCaptureSource() — returns { pid, bundleId, name } for the most likely
// meeting app currently capturing the mic, or null. Never throws.
static Napi::Value InputCaptureSource(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();
  std::vector<Candidate> candidates;
  if (!CollectCaptureCandidates(candidates) || candidates.empty()) return env.Null();
  const Candidate *best = &candidates[0];
  for (const Candidate &c : candidates) {
    if (c.score > best->score) best = &c;
  }
  return CandidateToObject(env, *best);
}

// inputCaptureSources() — returns an array of { pid, bundleId, name } for ALL
// non-self, non-denylisted processes currently capturing input. Returns null
// (NOT an empty array) when the underlying API is unavailable / query failed,
// so callers can distinguish "can't determine" from "nobody capturing" ([]).
// Never throws.
static Napi::Value InputCaptureSources(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();
  std::vector<Candidate> candidates;
  if (!CollectCaptureCandidates(candidates)) return env.Null();
  Napi::Array out = Napi::Array::New(env, candidates.size());
  uint32_t i = 0;
  for (const Candidate &c : candidates) {
    out.Set(i++, CandidateToObject(env, c));
  }
  return out;
}

Napi::Object InitInputCaptureSource(Napi::Env env, Napi::Object exports) {
  exports.Set("inputCaptureSource", Napi::Function::New(env, InputCaptureSource));
  exports.Set("inputCaptureSources", Napi::Function::New(env, InputCaptureSources));
  return exports;
}
