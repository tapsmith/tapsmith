import { useEffect, useRef, useState } from "react"
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native"
import { useTapsmithResetEpoch } from "@tapsmith/react-native"

// Covers that are not interactive controls (PILOT-979). The target counts its
// own taps, and so does the cover, so a test can tell where a touch went.
//
// - "Behind loading" sits under a loading overlay: a plain see-through view
//   holding an ActivityIndicator, with no onPress of its own. It swallows
//   touches as any view does (and counts them), but nothing in it is a
//   control. "Load briefly" shows it for 3 s; "Keep loading" until toggled.
// - "Field behind loading" is a text field under a second overlay shown at
//   the same time, for the focusing tap of type(), clear() and focus().
// - A PIN keypad under a see-through overlay with a spinner (PILOT-1630), as
//   a payment app shows while it checks an account. The overlay is laid over
//   the keypad's area from above the keys (the keys sit below a padding), so
//   iOS lists it before them: its children are listed top to bottom, not in
//   drawing order. "Load keypad" shows it for 3 s, "Keep keypad loading"
//   until toggled. Its taps count as loadingOverlay too.

export default function CoversScreen() {
  const [loading, setLoading] = useState(false)
  const [behindLoadingTaps, setBehindLoadingTaps] = useState(0)
  const [loadingOverlayTaps, setLoadingOverlayTaps] = useState(0)
  const [field, setField] = useState("")
  const [keypadLoading, setKeypadLoading] = useState(false)
  const [typed, setTyped] = useState("")
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const keypadTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // A warm reset navigates here rather than remounting, so clear local state
  // explicitly when the epoch moves.
  const resetEpoch = useTapsmithResetEpoch()
  useEffect(() => {
    if (resetEpoch === 0) return
    clearTimeout(hideTimer.current)
    clearTimeout(keypadTimer.current)
    setLoading(false)
    setBehindLoadingTaps(0)
    setLoadingOverlayTaps(0)
    setField("")
    setKeypadLoading(false)
    setTyped("")
  }, [resetEpoch])
  useEffect(
    () => () => {
      clearTimeout(hideTimer.current)
      clearTimeout(keypadTimer.current)
    },
    [],
  )

  const loadBriefly = () => {
    setLoading(true)
    clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setLoading(false), 3000)
  }

  const loadKeypad = () => {
    setKeypadLoading(true)
    clearTimeout(keypadTimer.current)
    keypadTimer.current = setTimeout(() => setKeypadLoading(false), 3000)
  }

  return (
    <View style={styles.container}>
      <Text testID="covers-counts" style={styles.counts}>
        {`behindLoading=${behindLoadingTaps} loadingOverlay=${loadingOverlayTaps}`}
      </Text>

      <View style={styles.controls}>
        <TouchableOpacity
          style={styles.smallButton}
          onPress={loadBriefly}
          accessibilityRole="button"
          accessibilityLabel="Load briefly"
        >
          <Text style={styles.smallButtonText}>Load briefly</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.smallButton}
          onPress={() => {
            clearTimeout(hideTimer.current)
            setLoading((l) => !l)
          }}
          accessibilityRole="button"
          accessibilityLabel={loading ? "Stop loading" : "Keep loading"}
        >
          <Text style={styles.smallButtonText}>{loading ? "Stop loading" : "Keep loading"}</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.stack}>
        <TouchableOpacity
          style={styles.button}
          onPress={() => setBehindLoadingTaps((n) => n + 1)}
          accessibilityRole="button"
          accessibilityLabel="Behind loading"
        >
          <Text style={styles.buttonText}>Behind loading</Text>
        </TouchableOpacity>
        {loading && (
          <View
            style={styles.loadingOverlay}
            testID="loading-overlay"
            onStartShouldSetResponder={() => true}
            onResponderRelease={() => setLoadingOverlayTaps((n) => n + 1)}
          >
            <ActivityIndicator color="#333" />
          </View>
        )}
      </View>

      <View style={styles.stack}>
        <TextInput
          style={styles.field}
          value={field}
          onChangeText={setField}
          placeholder="Write here"
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Field behind loading"
          testID="field-behind-loading"
        />
        {loading && (
          <View
            style={styles.loadingOverlay}
            testID="field-loading-overlay"
            onStartShouldSetResponder={() => true}
            onResponderRelease={() => setLoadingOverlayTaps((n) => n + 1)}
          >
            <ActivityIndicator color="#333" />
          </View>
        )}
      </View>

      <View style={styles.controls}>
        <TouchableOpacity
          style={styles.smallButton}
          onPress={loadKeypad}
          accessibilityRole="button"
          accessibilityLabel="Load keypad"
        >
          <Text style={styles.smallButtonText}>Load keypad</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.smallButton}
          onPress={() => {
            clearTimeout(keypadTimer.current)
            setKeypadLoading((l) => !l)
          }}
          accessibilityRole="button"
          accessibilityLabel={keypadLoading ? "Stop keypad loading" : "Keep keypad loading"}
        >
          <Text style={styles.smallButtonText}>
            {keypadLoading ? "Stop keypad loading" : "Keep keypad loading"}
          </Text>
        </TouchableOpacity>
      </View>
      <Text testID="keypad-typed" style={styles.counts}>{`typed=${typed}`}</Text>
      <View style={styles.keypadArea}>
        <View style={styles.keypad}>
          {["1", "2", "3"].map((k) => (
            <TouchableOpacity
              key={k}
              style={styles.key}
              onPress={() => setTyped((t) => t + k)}
              accessibilityRole="button"
              accessibilityLabel={`Key ${k}`}
              testID={`key-${k}`}
            >
              <Text style={styles.buttonText}>{k}</Text>
            </TouchableOpacity>
          ))}
        </View>
        {keypadLoading && (
          <View
            style={styles.keypadOverlay}
            testID="keypad-loading-overlay"
            onStartShouldSetResponder={() => true}
            onResponderRelease={() => setLoadingOverlayTaps((n) => n + 1)}
          >
            <ActivityIndicator size="large" color="#333" />
          </View>
        )}
      </View>
    </View>
  )
}

const fill = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: 16,
    gap: 12,
    backgroundColor: "#f5f5f5",
  },
  counts: {
    fontSize: 12,
  },
  controls: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  smallButton: {
    backgroundColor: "#555",
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  smallButtonText: {
    color: "#fff",
    fontSize: 14,
  },
  stack: {
    height: 56,
  },
  button: {
    ...fill,
    backgroundColor: "#007AFF",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "600",
  },
  field: {
    ...fill,
    backgroundColor: "#fff",
    borderRadius: 8,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  // The keys sit below a padding; the overlay starts at the area's top edge,
  // above them, so iOS lists it first.
  keypadArea: {
    paddingTop: 8,
  },
  keypad: {
    flexDirection: "row",
    gap: 8,
  },
  key: {
    flex: 1,
    height: 48,
    backgroundColor: "#007AFF",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  keypadOverlay: {
    ...fill,
    backgroundColor: "rgba(0, 0, 0, 0.25)",
    alignItems: "center",
    justifyContent: "center",
  },
  loadingOverlay: {
    ...fill,
    backgroundColor: "rgba(255, 255, 255, 0.6)",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
})
