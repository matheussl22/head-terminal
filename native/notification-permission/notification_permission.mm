// The app's notifications on macOS, through UNUserNotificationCenter.
//
// Electron (41) still posts through the deprecated NSUserNotificationCenter,
// which can neither report nor request the permission. And one app cannot
// use both: once it talks to UNUserNotificationCenter, usernoted denies its
// legacy posts ("You can't mix modern clients with legacy clients"). So the
// permission check, the posting and the click all live here.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

#include <string>

namespace {

napi_threadsafe_function g_activated = nullptr;

const char* StatusName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusDenied: return "denied";
    case UNAuthorizationStatusNotDetermined: return "not-determined";
    default: return "granted";  // authorized, provisional, ephemeral
  }
}

}  // namespace

// Shows the app's notifications even with the app in front (the renderer
// decides when that makes sense), and reports clicks to JS.
@interface HTNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation HTNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter*)center
       willPresentNotification:(UNNotification*)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
                    UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter*)center
    didReceiveNotificationResponse:(UNNotificationResponse*)response
             withCompletionHandler:(void (^)(void))completionHandler {
  if (g_activated != nullptr &&
      [response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
    id payload = response.notification.request.content.userInfo[@"payload"];
    NSString* text = [payload isKindOfClass:[NSString class]] ? payload : @"{}";
    napi_call_threadsafe_function(g_activated, strdup(text.UTF8String), napi_tsfn_nonblocking);
  }
  completionHandler();
}
@end

namespace {

HTNotificationDelegate* g_delegate = nil;

// ---- promises settled from system queues ---------------------------------

struct Work {
  napi_deferred deferred;
  napi_threadsafe_function tsfn;
};

// `data`: a strdup'ed string. "ok:<value>" resolves, "error:<message>" rejects.
void Settle(napi_env env, napi_value, void* context, void* data) {
  Work* work = static_cast<Work*>(context);
  char* raw = static_cast<char*>(data);
  if (env != nullptr) {
    std::string text(raw);
    napi_value value;
    if (text.rfind("error:", 0) == 0) {
      napi_value message;
      napi_create_string_utf8(env, text.c_str() + 6, NAPI_AUTO_LENGTH, &message);
      napi_create_error(env, nullptr, message, &value);
      napi_reject_deferred(env, work->deferred, value);
    } else {
      napi_create_string_utf8(env, text.c_str() + 3, NAPI_AUTO_LENGTH, &value);
      napi_resolve_deferred(env, work->deferred, value);
    }
  }
  free(raw);
  napi_release_threadsafe_function(work->tsfn, napi_tsfn_release);
  delete work;
}

napi_value Begin(napi_env env, const char* name, Work** out) {
  napi_value promise;
  Work* work = new Work();
  napi_create_promise(env, &work->deferred, &promise);
  napi_value resource;
  napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resource);
  napi_create_threadsafe_function(env, nullptr, nullptr, resource, 0, 1, nullptr, nullptr, work,
                                  Settle, &work->tsfn);
  *out = work;
  return promise;
}

void Finish(Work* work, NSString* answer) {
  napi_call_threadsafe_function(work->tsfn, strdup(answer.UTF8String), napi_tsfn_blocking);
}

void FinishWithStatus(Work* work) {
  [[UNUserNotificationCenter currentNotificationCenter]
      getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings* settings) {
        Finish(work, [NSString stringWithFormat:@"ok:%s", StatusName(settings.authorizationStatus)]);
      }];
}

NSString* StringArg(napi_env env, napi_value object, const char* key) {
  napi_value value;
  napi_valuetype type;
  if (napi_get_named_property(env, object, key, &value) != napi_ok) return nil;
  napi_typeof(env, value, &type);
  if (type != napi_string) return nil;
  size_t length = 0;
  napi_get_value_string_utf8(env, value, nullptr, 0, &length);
  std::string buffer(length, '\0');
  napi_get_value_string_utf8(env, value, buffer.data(), length + 1, &length);
  return [NSString stringWithUTF8String:buffer.c_str()];
}

bool BoolArg(napi_env env, napi_value object, const char* key) {
  napi_value value;
  bool result = false;
  if (napi_get_named_property(env, object, key, &value) == napi_ok) {
    napi_get_value_bool(env, value, &result);
  }
  return result;
}

// ---- exports ---------------------------------------------------------------

napi_value GetStatus(napi_env env, napi_callback_info) {
  Work* work;
  napi_value promise = Begin(env, "notificationStatus", &work);
  FinishWithStatus(work);
  return promise;
}

// Shows the system prompt the first time; afterwards only reports the answer.
napi_value Request(napi_env env, napi_callback_info) {
  Work* work;
  napi_value promise = Begin(env, "notificationRequest", &work);
  [[UNUserNotificationCenter currentNotificationCenter]
      requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound |
                                       UNAuthorizationOptionBadge)
                    completionHandler:^(BOOL, NSError*) {
                      FinishWithStatus(work);
                    }];
  return promise;
}

// show({ title, body, silent, payload }): payload is handed back on click.
napi_value Show(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Work* work;
  napi_value promise = Begin(env, "notificationShow", &work);
  if (argc < 1) {
    Finish(work, @"error:show needs an options object");
    return promise;
  }
  UNMutableNotificationContent* content = [[UNMutableNotificationContent alloc] init];
  content.title = StringArg(env, args[0], "title") ?: @"";
  content.body = StringArg(env, args[0], "body") ?: @"";
  if (!BoolArg(env, args[0], "silent")) content.sound = [UNNotificationSound defaultSound];
  NSString* payload = StringArg(env, args[0], "payload");
  if (payload != nil) content.userInfo = @{@"payload" : payload};
  UNNotificationRequest* request =
      [UNNotificationRequest requestWithIdentifier:[NSUUID UUID].UUIDString
                                           content:content
                                           trigger:nil];
  [[UNUserNotificationCenter currentNotificationCenter]
      addNotificationRequest:request
       withCompletionHandler:^(NSError* error) {
         Finish(work, error == nil
                          ? @"ok:"
                          : [NSString stringWithFormat:@"error:%@", error.localizedDescription]);
       }];
  return promise;
}

void CallActivated(napi_env env, napi_value callback, void*, void* data) {
  char* raw = static_cast<char*>(data);
  if (env != nullptr) {
    napi_value payload, undefined;
    napi_create_string_utf8(env, raw, NAPI_AUTO_LENGTH, &payload);
    napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, callback, 1, &payload, nullptr);
  }
  free(raw);
}

// onActivated(callback): a click on one of the app's notifications, with
// the payload it was shown with. Also installs the delegate.
napi_value OnActivated(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) {
    if (g_activated != nullptr) {
      napi_release_threadsafe_function(g_activated, napi_tsfn_abort);
      g_activated = nullptr;
    }
    napi_value resource;
    napi_create_string_utf8(env, "notificationActivated", NAPI_AUTO_LENGTH, &resource);
    napi_create_threadsafe_function(env, args[0], nullptr, resource, 0, 1, nullptr, nullptr,
                                    nullptr, CallActivated, &g_activated);
    // A listener must not keep the process alive.
    napi_unref_threadsafe_function(env, g_activated);
  }
  if (g_delegate == nil) {
    g_delegate = [[HTNotificationDelegate alloc] init];
    [UNUserNotificationCenter currentNotificationCenter].delegate = g_delegate;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"request", nullptr, Request, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"show", nullptr, Show, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"onActivated", nullptr, OnActivated, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 4, properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
