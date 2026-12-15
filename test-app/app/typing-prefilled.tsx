import { useEffect, useState } from "react"
import { StyleSheet, Text, TextInput, View } from "react-native"
import { useTapsmithResetEpoch } from "@tapsmith/react-native"

// Fields that already hold a value wider than they are, so a tap to focus
// one puts the caret mid-text: iOS type() must still add the typed text at
// the end (PILOT-1653). Each echoes what it holds:
//
// - "Prefilled input": a long single-line value, in "prefilled=<value>".
// - "Prefilled notes": a multi-line value of three lines, with each line
//   break shown as "|", in "notes=<value>".
// - "Prefilled digits": a long value on the number pad, in "digits=<value>".
// - "Quantity input": holds "1" and selects it as it takes the focus, so the
//   first key typed replaces it with the same character, in "quantity=<value>".
const PREFILLED = "someone.with.a.long.address+tag@example-domain.co.uk"
const PREFILLED_NOTES =
  "line one is here\nline two is a bit longer than one\nline three ends it all now"
const PREFILLED_DIGITS = "4000123456789010400012345678901040001234567890"
const QUANTITY = "1"

export default function TypingPrefilledScreen() {
  const [text, setText] = useState(PREFILLED)
  const [notes, setNotes] = useState(PREFILLED_NOTES)
  const [digits, setDigits] = useState(PREFILLED_DIGITS)
  const [quantity, setQuantity] = useState(QUANTITY)

  // A warm reset navigates here rather than remounting.
  const resetEpoch = useTapsmithResetEpoch()
  useEffect(() => {
    if (resetEpoch === 0) return
    setText(PREFILLED)
    setNotes(PREFILLED_NOTES)
    setDigits(PREFILLED_DIGITS)
    setQuantity(QUANTITY)
  }, [resetEpoch])

  return (
    <View style={styles.container}>
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={setText}
        placeholder="Prefilled input"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel="Prefilled input"
        testID="typing-prefilled-input"
      />
      <Text testID="typing-prefilled-value">{`prefilled=${text}`}</Text>

      <TextInput
        style={[styles.input, styles.notes]}
        value={notes}
        onChangeText={setNotes}
        multiline
        placeholder="Prefilled notes"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel="Prefilled notes"
        testID="typing-prefilled-notes"
      />
      <Text testID="typing-prefilled-notes-value">{`notes=${notes.replace(/\n/g, "|")}`}</Text>

      <TextInput
        style={styles.input}
        value={digits}
        onChangeText={setDigits}
        keyboardType="number-pad"
        placeholder="Prefilled digits"
        accessibilityLabel="Prefilled digits"
        testID="typing-prefilled-digits"
      />
      <Text testID="typing-prefilled-digits-value">{`digits=${digits}`}</Text>

      <TextInput
        style={styles.input}
        value={quantity}
        onChangeText={setQuantity}
        selectTextOnFocus
        keyboardType="number-pad"
        placeholder="Quantity input"
        accessibilityLabel="Quantity input"
        testID="typing-quantity-input"
      />
      <Text testID="typing-quantity-value">{`quantity=${quantity}`}</Text>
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
  notes: {
    height: 100,
  },
})
