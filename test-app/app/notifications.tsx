import { useCallback, useEffect, useState } from "react"
import { Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native"
import * as Notifications from "expo-notifications"
import { ALERTS_CHANNEL, pushData } from "../components/notifications"

function describeData(data: Record<string, unknown>): string {
  const keys = Object.keys(data).sort()
  if (keys.length === 0) return "(none)"
  return keys
    .map((key) => `${key}=${typeof data[key] === "string" ? data[key] : JSON.stringify(data[key])}`)
    .join(", ")
}

/**
 * The receiving end of `device.sendPush()`: shows the last push the app
 * received while in front (its title, body and data), and lists the
 * notifications the system holds for it (posted while it was in the
 * background).
 */
export default function NotificationsScreen() {
  const [permission, setPermission] = useState("unknown")
  const [received, setReceived] = useState(0)
  const [last, setLast] = useState<{ title: string; body: string; data: string } | null>(null)
  const [delivered, setDelivered] = useState<string[] | null>(null)

  useEffect(() => {
    const subscription = Notifications.addNotificationReceivedListener((notification) => {
      const { title, body } = notification.request.content
      setLast({
        title: title ?? "(none)",
        body: body ?? "(none)",
        data: describeData(pushData(notification)),
      })
      setReceived((count) => count + 1)
    })
    return () => subscription.remove()
  }, [])

  // Provisional authorization on iOS is granted without an alert, and is
  // enough for a push to reach the app and Notification Center. Android 13+
  // shows its runtime dialog unless the test granted POST_NOTIFICATIONS.
  const allow = useCallback(async () => {
    try {
      const result = await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true, allowProvisional: true },
      })
      const provisional =
        Platform.OS === "ios" &&
        result.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
      setPermission(provisional ? "provisional" : result.status)
    } catch {
      setPermission("error")
    }
  }, [])

  const listDelivered = useCallback(async () => {
    try {
      const shown = await Notifications.getPresentedNotificationsAsync()
      setDelivered(shown.map((n) => n.request.content.title ?? "(untitled)"))
    } catch {
      setDelivered(["error"])
    }
  }, [])

  // Posted by the app itself, so it needs no push service: it works on a
  // physical iPhone too. Tapping it opens the Toggles screen.
  const postLocal = useCallback(async () => {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: "Reminder from the test app",
        body: "Tap to open Toggles",
        data: { url: "/toggles" },
      },
      trigger: Platform.OS === "android" ? { channelId: ALERTS_CHANNEL } : null,
    })
  }, [])

  const clearDelivered = useCallback(async () => {
    await Notifications.dismissAllNotificationsAsync()
    setDelivered([])
  }, [])

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.heading} accessibilityRole="header">
        Notifications
      </Text>

      <View style={styles.row}>
        <Text style={styles.label}>Permission</Text>
        <Text style={styles.value} testID="notification-permission">
          {permission}
        </Text>
      </View>
      <TouchableOpacity
        style={styles.button}
        onPress={allow}
        accessibilityRole="button"
        accessibilityLabel="Allow notifications"
      >
        <Text style={styles.buttonText}>Allow notifications</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={styles.button}
        onPress={postLocal}
        accessibilityRole="button"
        accessibilityLabel="Post a local notification"
      >
        <Text style={styles.buttonText}>Post a local notification</Text>
      </TouchableOpacity>

      <Text style={styles.section}>Received in the foreground</Text>
      <Text style={styles.value} testID="push-count">
        Received {received}
      </Text>
      <Text style={styles.value} testID="push-title">
        {last?.title ?? "-"}
      </Text>
      <Text style={styles.value} testID="push-body">
        {last?.body ?? "-"}
      </Text>
      <Text style={styles.value} testID="push-data">
        {last?.data ?? "-"}
      </Text>

      <Text style={styles.section}>Delivered to the system</Text>
      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.flex]}
          onPress={listDelivered}
          accessibilityRole="button"
          accessibilityLabel="List delivered notifications"
        >
          <Text style={styles.buttonText}>List delivered</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.flex]}
          onPress={clearDelivered}
          accessibilityRole="button"
          accessibilityLabel="Clear delivered notifications"
        >
          <Text style={styles.buttonText}>Clear delivered</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.value} testID="delivered-notifications">
        {delivered === null ? "-" : delivered.length === 0 ? "(none)" : delivered.join(", ")}
      </Text>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#f5f5f5",
    padding: 16,
  },
  heading: {
    fontSize: 24,
    fontWeight: "bold",
    marginBottom: 16,
    color: "#1a1a1a",
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 8,
  },
  label: {
    fontSize: 16,
    fontWeight: "600",
    color: "#333",
  },
  section: {
    fontSize: 18,
    fontWeight: "600",
    marginTop: 24,
    marginBottom: 8,
    color: "#1a1a1a",
  },
  value: {
    fontSize: 16,
    color: "#1a1a1a",
    marginBottom: 6,
  },
  buttonRow: {
    flexDirection: "row",
    gap: 8,
  },
  flex: {
    flex: 1,
  },
  button: {
    backgroundColor: "#007AFF",
    borderRadius: 8,
    paddingHorizontal: 20,
    paddingVertical: 12,
    alignItems: "center",
    marginBottom: 8,
  },
  buttonText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "600",
  },
})
