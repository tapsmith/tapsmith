// Reliability scenarios R1–R5: each one sets a trap that real apps set, and a test passes only if
// the tool waits for, or works around, it the way a user would.
import { useEffect, useRef, useState } from "react"
import { Animated, Dimensions, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Body, Button, colors, Screen, styles as ui } from "../ui"

// R1: a self-paging carousel next to the button under test. React Native cancels a press when a
// scroll event arrives while the finger is down, so a long touch hold loses taps here.
export const CAROUSEL_PAGE_MS = 2500
const cards = ["Spring sale", "Free delivery", "New arrivals", "Gift cards"]
export function Carousel() {
  const [added, setAdded] = useState(0)
  const scroller = useRef<ScrollView>(null)
  const width = Dimensions.get("window").width - 32
  useEffect(() => {
    let page = 0
    const timer = setInterval(() => {
      page = (page + 1) % cards.length
      scroller.current?.scrollTo({ x: page * width, animated: true })
    }, CAROUSEL_PAGE_MS)
    return () => clearInterval(timer)
  }, [width])
  return (
    <Screen title="Carousel">
      <ScrollView ref={scroller} horizontal pagingEnabled showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}>
        {cards.map((card) => (
          <View key={card} style={[stress.card, { width }]}>
            <Text style={stress.cardText}>{card}</Text>
          </View>
        ))}
      </ScrollView>
      <Button testID="carousel-add" label="Add to basket" onPress={() => setAdded((n) => n + 1)} />
      <Body testID="added">Added {added}</Body>
    </Screen>
  )
}

// R2: a toast that appears 400 ms after the tap and stays for 1.5 s.
export function Toast() {
  const [visible, setVisible] = useState(false)
  return (
    <Screen title="Toast">
      <Button
        testID="save"
        label="Save"
        onPress={() => {
          setTimeout(() => {
            setVisible(true)
            setTimeout(() => setVisible(false), 1500)
          }, 400)
        }}
      />
      {visible ? (
        <View testID="toast" style={stress.toast}>
          <Text style={stress.toastText}>Saved</Text>
        </View>
      ) : null}
    </Screen>
  )
}

// R3: the submit button sits at the bottom of the screen, where the keyboard covers it once the
// field has focus. No KeyboardAvoidingView, as in many real apps.
export function Keyboard() {
  const [text, setText] = useState("")
  const [submitted, setSubmitted] = useState<string | null>(null)
  const insets = useSafeAreaInsets()
  return (
    <Screen title="Keyboard">
      <View style={ui.field}>
        <Text style={ui.fieldLabel}>Note</Text>
        <TextInput
          testID="note"
          accessibilityLabel="Note"
          autoCapitalize="none"
          autoCorrect={false}
          value={text}
          onChangeText={setText}
          style={ui.input}
        />
      </View>
      <Body testID="submitted">Submitted: {submitted ?? "nothing"}</Body>
      <View style={[stress.bottom, { bottom: insets.bottom + 16 }]}>
        <Button testID="submit" label="Submit" onPress={() => setSubmitted(text)} />
      </View>
    </Screen>
  )
}

// R4: a "Please wait" overlay slides over the screen 300 ms after it opens and swallows touches
// until 1.5 s. A tap that lands on the overlay is lost.
export const OVERLAY_IN_MS = 300
export const OVERLAY_OUT_MS = 1500
export function LateOverlay() {
  const [continued, setContinued] = useState(false)
  const [overlay, setOverlay] = useState(false)
  const slide = useRef(new Animated.Value(1)).current
  useEffect(() => {
    const inTimer = setTimeout(() => {
      setOverlay(true)
      Animated.timing(slide, { toValue: 0, duration: 200, useNativeDriver: true }).start()
    }, OVERLAY_IN_MS)
    const outTimer = setTimeout(() => {
      Animated.timing(slide, { toValue: 1, duration: 200, useNativeDriver: true }).start(() => setOverlay(false))
    }, OVERLAY_OUT_MS)
    return () => {
      clearTimeout(inTimer)
      clearTimeout(outTimer)
    }
  }, [slide])
  const height = Dimensions.get("window").height
  return (
    <View style={{ flex: 1 }}>
      <Screen title="Late overlay">
        <Button testID="continue" label="Continue" onPress={() => setContinued(true)} />
        <Body testID="continued">{continued ? "Continued" : "Waiting"}</Body>
      </Screen>
      {overlay ? (
        <Animated.View
          testID="overlay"
          onStartShouldSetResponder={() => true}
          style={[stress.overlay, { transform: [{ translateY: Animated.multiply(slide, height) }] }]}
        >
          <Text style={stress.overlayText}>Please wait</Text>
        </Animated.View>
      ) : null}
    </View>
  )
}

// R5: a PIN keypad that slides up as the screen opens. Enter 1234 twice.
export function Pin() {
  const [first, setFirst] = useState<string | null>(null)
  const [entry, setEntry] = useState("")
  const [done, setDone] = useState(false)
  const rise = useRef(new Animated.Value(1)).current
  useEffect(() => {
    Animated.timing(rise, { toValue: 0, duration: 450, useNativeDriver: true }).start()
  }, [rise])
  const press = (digit: string) => {
    if (done) return
    const next = entry + digit
    if (next.length < 4) return setEntry(next)
    if (first === null) {
      setFirst(next)
      setEntry("")
    } else if (next === first) {
      setDone(true)
      setEntry("")
    } else {
      setFirst(null)
      setEntry("")
    }
  }
  const prompt = done ? "PIN set" : first === null ? "Choose a PIN" : "Confirm your PIN"
  return (
    <Screen title="PIN pad">
      <Body testID="pin-prompt">{prompt}</Body>
      <Text testID="pin-dots" style={stress.dots}>
        {"●".repeat(entry.length).padEnd(4, "○")}
      </Text>
      <Animated.View style={[stress.keypad, { transform: [{ translateY: Animated.multiply(rise, 400) }] }]}>
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"].map((d) => (
          <Pressable
            key={d}
            testID={`key-${d}`}
            accessibilityRole="button"
            accessibilityLabel={d}
            onPress={() => press(d)}
            style={({ pressed }) => [stress.key, pressed && { backgroundColor: colors.soft }]}
          >
            <Text style={stress.keyText}>{d}</Text>
          </Pressable>
        ))}
      </Animated.View>
    </Screen>
  )
}

const stress = StyleSheet.create({
  card: { height: 140, borderRadius: 14, backgroundColor: colors.soft, alignItems: "center", justifyContent: "center" },
  cardText: { fontSize: 22, fontWeight: "600", color: colors.brand },
  toast: { alignSelf: "center", backgroundColor: colors.ink, borderRadius: 20, paddingHorizontal: 18, paddingVertical: 10 },
  toastText: { color: "#fff", fontSize: 15 },
  bottom: { position: "absolute", left: 16, right: 16 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(17,24,39,0.85)",
    alignItems: "center",
    justifyContent: "center",
  },
  overlayText: { color: "#fff", fontSize: 20, fontWeight: "600" },
  dots: { fontSize: 28, letterSpacing: 8, textAlign: "center", color: colors.brand },
  keypad: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 12, marginTop: "auto" },
  key: { width: "28%", height: 64, borderRadius: 12, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  keyText: { fontSize: 24, color: colors.ink },
})
