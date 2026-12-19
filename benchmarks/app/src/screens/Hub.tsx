// S1 asserts this screen's title. Every other scenario starts with one tap on its row here.
import { Pressable, StyleSheet, Text, View } from "react-native"
import type { RootStackParamList, ScreenProps } from "../navigation"
import { colors, Screen } from "../ui"

const rows: { id: string; label: string; route: keyof RootStackParamList }[] = [
  { id: "open-j1", label: "J1 · Shop journey", route: "SignIn" },
  { id: "open-s2", label: "S2 · Counter", route: "Counter" },
  { id: "open-s3", label: "S3 · Text entry", route: "TextEntry" },
  { id: "open-s4", label: "S4 · Long list", route: "LongList" },
  { id: "open-s5", label: "S5 · Navigation", route: "NavTabs" },
  { id: "open-s6", label: "S6 · Slow content", route: "Async" },
  { id: "open-s7", label: "S7 · Permission", route: "Permission" },
  { id: "open-r1", label: "R1 · Carousel", route: "Carousel" },
  { id: "open-r2", label: "R2 · Toast", route: "Toast" },
  { id: "open-r3", label: "R3 · Keyboard", route: "Keyboard" },
  { id: "open-r4", label: "R4 · Loading overlay", route: "LateOverlay" },
  { id: "open-r5", label: "R5 · PIN pad", route: "Pin" },
]

export function Hub({ navigation }: ScreenProps<"Hub">) {
  return (
    <Screen title="Tapsmith Bench" back={false}>
      <View style={styles.list}>
        {rows.map((row) => (
          <Pressable
            key={row.id}
            testID={row.id}
            accessibilityRole="button"
            onPress={() => navigation.navigate(row.route as never)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <Text style={styles.rowText}>{row.label}</Text>
            <Text style={styles.chevron}>›</Text>
          </Pressable>
        ))}
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  list: { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 12, overflow: "hidden" },
  row: {
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  pressed: { backgroundColor: colors.soft },
  rowText: { flex: 1, fontSize: 16, color: colors.ink },
  chevron: { fontSize: 20, color: colors.muted },
})
