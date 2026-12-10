import { router } from "expo-router"
import { useEffect } from "react"
import { Platform } from "react-native"
import * as Notifications from "expo-notifications"

// A push that arrives while the app is in front is shown as a banner too, as
// most apps configure it. Set before anything renders, so it holds on every
// screen.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    // Android shows a notification posted silently in the shade only, never
    // as a heads-up notification.
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
})

/**
 * An Android channel whose notifications pop up as a heads-up banner over
 * the app: a channel of high importance, which a push names with
 * `android: { channelId: ALERTS_CHANNEL }`. A push the app receives in the
 * background goes to Firebase's fallback channel, which posts into the
 * shade only.
 */
export const ALERTS_CHANNEL = "alerts"

/**
 * The push's custom data. On Android it is the FCM message's data map (which
 * leaves out the message's `google.*` / `gcm.*` keys). On iOS
 * it is the APNs payload's own keys, everything but `aps` (expo-notifications'
 * `content.data` reads only the `body` key that Expo's push service nests its
 * data under, so a push from another backend would show nothing there).
 */
export function pushData(notification: Notifications.Notification): Record<string, unknown> {
  const { trigger } = notification.request
  if (trigger && typeof trigger === "object" && "type" in trigger && trigger.type === "push") {
    if (trigger.payload) {
      const { aps: _aps, ...rest } = trigger.payload
      return rest
    }
    if (trigger.remoteMessage) {
      // `dataString` is expo-notifications' copy of the `body` key, not the
      // message's own data.
      const { dataString: _dataString, ...rest } = trigger.remoteMessage.data ?? {}
      return rest
    }
  }
  return notification.request.content.data ?? {}
}

/**
 * Opens the screen a tapped notification names in its data's `url` (an
 * app path such as `/toggles`), whether the tap brought the app to the front
 * or launched it. A test checks a notification tap lands where it should by
 * the screen that opens.
 */
export function useNotificationRouting() {
  useEffect(() => {
    if (Platform.OS === "android") {
      Notifications.setNotificationChannelAsync(ALERTS_CHANNEL, {
        name: "Alerts",
        importance: Notifications.AndroidImportance.MAX,
      }).catch(() => {})
    }
    const open = (response: Notifications.NotificationResponse | null | undefined) => {
      if (!response || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return
      const data = pushData(response.notification)
      const url = data.url ?? response.notification.request.content.data?.url
      if (typeof url === "string" && url.startsWith("/")) {
        // Handled once: a later remount must not open it again.
        Notifications.clearLastNotificationResponse()
        router.push(url as never)
      }
    }
    // A tap that launched the app arrived before this listener.
    open(Notifications.getLastNotificationResponse())
    const subscription = Notifications.addNotificationResponseReceivedListener(open)
    return () => subscription.remove()
  }, [])
}
