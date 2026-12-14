import AsyncStorage from "@react-native-async-storage/async-storage"
import { TapsmithTestHooks } from "@tapsmith/react-native"
import * as Linking from "expo-linking"
import { Stack } from "expo-router"
import type { ReactNode } from "react"
import { StyleSheet, View } from "react-native"
import { useNotificationRouting } from "../components/notifications"
import { AuthProvider, useAuth } from "./auth-context"

/**
 * Tapsmith's in-app reset hooks. Renders the always-present marker Tapsmith
 * detects (so `appReset: 'auto'` becomes a warm, per-test reset) and handles
 * the reset links it opens: clear app state, then let expo-router land on the
 * requested route. Between tests that restore the same saved app state, a
 * reset that keeps the data reloads the session from storage instead. The legacy `/__reset` route stays for the explicit
 * `resetAppDeepLink` configuration exercised by `tapsmith.config.ios-mixed.mjs`.
 *
 * Enabled in dev builds and in release builds made with
 * `EXPO_PUBLIC_TAPSMITH_HOOKS=1` (the e2e workflows set it). `enabled` is
 * passed from app code exactly as the docs say: Expo inlines `EXPO_PUBLIC_*`
 * only in app code, never inside node_modules, so a stock app that installs
 * the package from npm cannot rely on the package reading the flag itself
 * (this app links it with `file:`, which would hide that). It wraps the
 * navigator, as the docs say, so every reset remounts the app and no screen
 * keeps one test's React state into the next.
 */
function TapsmithHooks({ children }: { children: ReactNode }) {
  const { resetAppState, reloadFromStorage } = useAuth()
  return (
    <TapsmithTestHooks
      urlPrefix={Linking.createURL("/")}
      enabled={__DEV__ || process.env.EXPO_PUBLIC_TAPSMITH_HOOKS === "1"}
      onReset={resetAppState}
      // Keep a restored appState between tests that write nothing: count
      // writes to AsyncStorage (the only store this app persists to) and
      // reload the session from it instead of clearing it.
      track={TRACKED_STORES}
      onReload={reloadFromStorage}
    >
      {children}
    </TapsmithTestHooks>
  )
}

const TRACKED_STORES = [AsyncStorage]

export default function RootLayout() {
  // A tapped notification opens the screen its data names (e2e notifications tests).
  useNotificationRouting()
  return (
    <AuthProvider>
      <View style={styles.container}>
        <TapsmithHooks>
          <Stack
            screenOptions={{
              headerBackTitle: "Back",
            }}
          >
            <Stack.Screen name="index" options={{ title: "Tapsmith Test App" }} />
            <Stack.Screen name="__reset" options={{ headerShown: false }} />
            <Stack.Screen name="login" options={{ title: "Login Form" }} />
            <Stack.Screen name="profile" options={{ title: "Profile" }} />
            <Stack.Screen name="list" options={{ title: "List" }} />
            <Stack.Screen name="toggles" options={{ title: "Toggles" }} />
            <Stack.Screen name="checklist" options={{ title: "Checklist" }} />
            <Stack.Screen name="spinner" options={{ title: "Spinner" }} />
            <Stack.Screen name="gestures" options={{ title: "Gestures", gestureEnabled: false }} />
            <Stack.Screen name="drag" options={{ title: "Drag and Drop", gestureEnabled: false }} />
            <Stack.Screen
              name="turned"
              options={{ title: "Turned Gestures", gestureEnabled: false }}
            />
            <Stack.Screen name="dialogs" options={{ title: "Dialogs" }} />
            <Stack.Screen name="visibility" options={{ title: "Visibility" }} />
            <Stack.Screen name="accessibility" options={{ title: "Accessibility" }} />
            <Stack.Screen name="permissions" options={{ title: "Permissions" }} />
            <Stack.Screen name="clipboard" options={{ title: "Clipboard" }} />
            <Stack.Screen name="notifications" options={{ title: "Notifications" }} />
            <Stack.Screen name="keychain" options={{ title: "Keychain" }} />
            <Stack.Screen name="preferences" options={{ title: "Preferences" }} />
            <Stack.Screen name="slow-load" options={{ title: "Slow Load" }} />
            <Stack.Screen name="delayed-list" options={{ title: "Delayed List" }} />
            <Stack.Screen name="animating" options={{ title: "Animating" }} />
            <Stack.Screen name="carousel" options={{ title: "Carousel" }} />
            <Stack.Screen name="scroll" options={{ title: "Scroll" }} />
            <Stack.Screen name="api-calls" options={{ title: "API Calls" }} />
            <Stack.Screen name="chat" options={{ title: "Chat" }} />
            <Stack.Screen name="occlusion" options={{ title: "Occlusion" }} />
            <Stack.Screen name="covers" options={{ title: "Covers" }} />
            <Stack.Screen name="keyboard" options={{ title: "Keyboard" }} />
            <Stack.Screen name="typing" options={{ title: "Typing" }} />
            <Stack.Screen name="typing-repair" options={{ title: "Typing repair" }} />
            <Stack.Screen name="typing-prefilled" options={{ title: "Typing prefilled" }} />
            <Stack.Screen name="text-matching" options={{ title: "Text Matching" }} />
            <Stack.Screen name="webview" options={{ title: "WebView" }} />
            <Stack.Screen name="tabs" options={{ title: "Tabs" }} />
            <Stack.Screen name="tab-bar-scroll" options={{ title: "Tab Bar Scroll" }} />
            <Stack.Screen name="status-bar" options={{ headerShown: false }} />
            <Stack.Screen name="native-tabs" options={{ title: "Native Tabs" }} />
            <Stack.Screen name="roles" options={{ title: "Roles" }} />
            <Stack.Screen name="stack/[level]" options={{ title: "Stack" }} />
          </Stack>
        </TapsmithHooks>
      </View>
    </AuthProvider>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
})
