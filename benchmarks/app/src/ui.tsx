// Shared building blocks. Every element a test touches has a testID, the same on both platforms,
// so no tool needs platform-specific locators.
import { useNavigation } from "@react-navigation/native"
import type { ReactNode } from "react"
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"

export const colors = {
  bg: "#ffffff",
  ink: "#111827",
  muted: "#6b7280",
  line: "#e5e7eb",
  brand: "#4f46e5",
  brandInk: "#ffffff",
  soft: "#eef2ff",
}

export function Screen({
  title,
  back = true,
  right,
  scroll = false,
  children,
}: {
  title: string
  back?: boolean
  right?: ReactNode
  scroll?: boolean
  children: ReactNode
}) {
  const insets = useSafeAreaInsets()
  const navigation = useNavigation()
  const Body = scroll ? ScrollView : View
  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        {back ? (
          <Pressable testID="back" accessibilityRole="button" accessibilityLabel="Back" onPress={() => navigation.goBack()} style={styles.backButton} hitSlop={8}>
            <Text style={styles.backText}>‹ Back</Text>
          </Pressable>
        ) : null}
        <Text accessibilityRole="header" style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <View style={styles.headerRight}>{right}</View>
      </View>
      <Body
        style={styles.body}
        contentContainerStyle={scroll ? [styles.bodyContent, { paddingBottom: insets.bottom + 24 }] : undefined}
        keyboardShouldPersistTaps={scroll ? "handled" : undefined}
      >
        {scroll ? children : <View style={[styles.bodyContent, styles.fill, { paddingBottom: insets.bottom + 16 }]}>{children}</View>}
      </Body>
    </View>
  )
}

export function Button({
  testID,
  label,
  onPress,
  variant = "primary",
  disabled,
}: {
  testID: string
  label: string
  onPress: () => void
  variant?: "primary" | "secondary"
  disabled?: boolean
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        variant === "secondary" && styles.buttonSecondary,
        disabled && styles.buttonDisabled,
        pressed && styles.buttonPressed,
      ]}
    >
      <Text style={[styles.buttonText, variant === "secondary" && styles.buttonTextSecondary]}>{label}</Text>
    </Pressable>
  )
}

export function Field(props: TextInputProps & { testID: string; label: string }) {
  const { label, ...rest } = props
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        placeholderTextColor={colors.muted}
        style={styles.input}
        {...rest}
      />
    </View>
  )
}

export function Body({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <Text testID={testID} style={styles.text}>
      {children}
    </Text>
  )
}

export const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
    gap: 8,
  },
  backButton: { paddingVertical: 8, paddingRight: 8 },
  backText: { fontSize: 17, color: colors.brand },
  title: { flex: 1, fontSize: 18, fontWeight: "600", color: colors.ink },
  headerRight: { flexDirection: "row", alignItems: "center" },
  body: { flex: 1 },
  bodyContent: { padding: 16, gap: 12 },
  fill: { flex: 1 },
  button: {
    minHeight: 48,
    borderRadius: 10,
    backgroundColor: colors.brand,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  buttonSecondary: { backgroundColor: colors.soft },
  buttonDisabled: { opacity: 0.4 },
  buttonPressed: { opacity: 0.7 },
  buttonText: { color: colors.brandInk, fontSize: 16, fontWeight: "600" },
  buttonTextSecondary: { color: colors.brand },
  field: { gap: 4 },
  fieldLabel: { fontSize: 13, color: colors.muted },
  input: {
    minHeight: 46,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 16,
    color: colors.ink,
  },
  text: { fontSize: 16, color: colors.ink },
})
