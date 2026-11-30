import { useEffect, useRef, useState } from "react"
import { StyleSheet, Text, TextInput, View } from "react-native"
import { useTapsmithResetEpoch } from "@tapsmith/react-native"

// Fields that make iOS type() and clear() empty a field and type it again
// (PILOT-1545). Each misbehaves once per visit, so typing it again gets the
// text:
//
// - "Scrambling input" swaps the second and third characters the first time
//   it holds three or more, as a React Native field re-rendering on its first
//   characters did ("E2E Char 1796040111112" came out
//   "EE Char 17960401111122"). It capitalizes words, like that name field.
//   What it holds is echoed in "scramble=<value>", and how many times it
//   scrambled in "scrambles=<n>".
// - "Echoing input" puts its text back 100 ms after it is first emptied, as a
//   controlled field echoing a stale value does. What it holds is echoed in
//   "echo=<value>", and how many times it put its text back in "echoes=<n>".
// - "Plain input" is a controlled field that does nothing unusual, for long
//   values that clear() must empty. What it holds is echoed in
//   "plain=<value>".
const ECHO_MS = 100

export default function TypingRepairScreen() {
  const [scramble, setScramble] = useState("")
  const scrambled = useRef(false)
  const [scrambles, setScrambles] = useState(0)
  const [echo, setEcho] = useState("")
  const echoed = useRef(false)
  const [echoes, setEchoes] = useState(0)
  const [plain, setPlain] = useState("")

  // A warm reset navigates here rather than remounting.
  const resetEpoch = useTapsmithResetEpoch()
  useEffect(() => {
    if (resetEpoch === 0) return
    setScramble("")
    scrambled.current = false
    setScrambles(0)
    setEcho("")
    echoed.current = false
    setEchoes(0)
    setPlain("")
  }, [resetEpoch])

  return (
    <View style={styles.container}>
      <TextInput
        style={styles.input}
        value={scramble}
        onChangeText={(text) => {
          if (!scrambled.current && scramble.length < 3 && text.length >= 3) {
            scrambled.current = true
            setScrambles((n) => n + 1)
            setScramble(text[0] + text[2] + text[1] + text.slice(3))
            return
          }
          setScramble(text)
        }}
        placeholder="Scrambling input"
        autoCapitalize="words"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel="Scrambling input"
        testID="typing-scrambling-input"
      />
      <Text testID="typing-scrambling-value">{`scramble=${scramble}`}</Text>
      <Text testID="typing-scrambling-count">{`scrambles=${scrambles}`}</Text>

      <TextInput
        style={styles.input}
        value={echo}
        onChangeText={(text) => {
          const held = echo
          setEcho(text)
          if (!echoed.current && text === "" && held !== "") {
            echoed.current = true
            setTimeout(() => {
              setEchoes((n) => n + 1)
              setEcho(held)
            }, ECHO_MS)
          }
        }}
        placeholder="Echoing input"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel="Echoing input"
        testID="typing-echoing-input"
      />
      <Text testID="typing-echoing-value">{`echo=${echo}`}</Text>
      <Text testID="typing-echoing-count">{`echoes=${echoes}`}</Text>

      <TextInput
        style={styles.input}
        value={plain}
        onChangeText={setPlain}
        placeholder="Plain input"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel="Plain input"
        testID="typing-plain-input"
      />
      <Text testID="typing-plain-value">{`plain=${plain}`}</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: 16,
    gap: 12,
    backgroundColor: "#f5f5f5",
  },
  input: {
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    padding: 12,
    fontSize: 16,
  },
})
