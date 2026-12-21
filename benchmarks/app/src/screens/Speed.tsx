// Speed microbenchmarks S2–S7.
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs"
import * as Location from "expo-location"
import { useState } from "react"
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native"
import type { ScreenProps } from "../navigation"
import { Body, Button, colors, Field, Screen } from "../ui"

// S2: 20 sequential taps, then assert the count.
export function Counter() {
  const [count, setCount] = useState(0)
  return (
    <Screen title="Counter">
      <Body testID="count">Count: {count}</Body>
      <Button testID="increment" label="Increment" onPress={() => setCount((c) => c + 1)} />
    </Screen>
  )
}

// S3: type 50 characters, then assert the echo (asserting a field's own value differs per tool).
export function TextEntry() {
  const [text, setText] = useState("")
  return (
    <Screen title="Text entry">
      <Field testID="text-input" label="Message" value={text} onChangeText={setText} placeholder="Type here" />
      <Body testID="echo">You typed: {text}</Body>
    </Screen>
  )
}

// S4: scroll a 500-row virtualised list to row 420 and tap it.
const listRows = Array.from({ length: 500 }, (_, i) => `Row ${i + 1}`)
export function LongList() {
  const [selected, setSelected] = useState<string | null>(null)
  return (
    <Screen title="Long list">
      <Body testID="selected">Selected: {selected ?? "none"}</Body>
      <FlatList
        testID="long-list"
        data={listRows}
        keyExtractor={(item) => item}
        style={styles.list}
        renderItem={({ item }) => (
          <Pressable
            testID={`row-${item.slice(4)}`}
            accessibilityRole="button"
            onPress={() => setSelected(item)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <Text style={styles.rowText}>{item}</Text>
          </Pressable>
        )}
      />
    </Screen>
  )
}

// S5: 10 tab switches on a real tab bar, then 5 pushes and 5 pops.
const Tabs = createBottomTabNavigator()
function TabPage({ name, navigation }: { name: string; navigation: { navigate: (route: "Level", params: { n: number }) => void } }) {
  return (
    <View style={styles.tabPage}>
      <Body testID="tab-title">Tab: {name}</Body>
      <Button testID="push-level-1" label="Push level 1" onPress={() => navigation.navigate("Level", { n: 1 })} />
    </View>
  )
}
export function NavTabs() {
  return (
    <Screen title="Navigation">
      <View style={styles.fillNoPad}>
        <Tabs.Navigator screenOptions={{ headerShown: false, tabBarIconStyle: { display: "none" }, tabBarLabelStyle: { fontSize: 15 } }}>
          {["Alpha", "Beta", "Gamma"].map((name) => (
            <Tabs.Screen key={name} name={name} options={{ tabBarButtonTestID: `tab-${name.toLowerCase()}` }}>
              {(props) => <TabPage name={name} navigation={props.navigation.getParent() as never} />}
            </Tabs.Screen>
          ))}
        </Tabs.Navigator>
      </View>
    </Screen>
  )
}
export function Level({ route, navigation }: ScreenProps<"Level">) {
  const { n } = route.params
  return (
    <Screen title="Stack">
      <Body testID="level">Level {n}</Body>
      <Button testID={`push-level-${n + 1}`} label={`Push level ${n + 1}`} onPress={() => navigation.push("Level", { n: n + 1 })} />
    </Screen>
  )
}

// S6: content arrives 2 s after the tap, behind a spinner.
export const ASYNC_DELAY_MS = 2000
export function Async() {
  const [state, setState] = useState<"idle" | "loading" | "done">("idle")
  return (
    <Screen title="Slow content">
      <Button
        testID="load"
        label="Load"
        disabled={state === "loading"}
        onPress={() => {
          setState("loading")
          setTimeout(() => setState("done"), ASYNC_DELAY_MS)
        }}
      />
      {state === "loading" ? <ActivityIndicator testID="spinner" size="large" color={colors.brand} /> : null}
      {state === "done" ? <Body testID="loaded">Loaded 42 items</Body> : null}
    </Screen>
  )
}

// S7: accept the system location-permission dialog.
export function Permission() {
  const [status, setStatus] = useState("not asked")
  return (
    <Screen title="Permission">
      <Button
        testID="request-location"
        label="Request location"
        onPress={async () => {
          const result = await Location.requestForegroundPermissionsAsync()
          setStatus(result.status)
        }}
      />
      <Body testID="permission-status">Location: {status}</Body>
    </Screen>
  )
}

const styles = StyleSheet.create({
  list: { flex: 1, marginHorizontal: -16 },
  row: { height: 52, justifyContent: "center", paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  pressed: { backgroundColor: colors.soft },
  rowText: { fontSize: 16, color: colors.ink },
  tabPage: { flex: 1, padding: 16, gap: 12 },
  fillNoPad: { flex: 1, margin: -16 },
})
