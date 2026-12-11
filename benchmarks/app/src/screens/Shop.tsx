// J1: sign in, search, pick options, add to basket, check out, see the confirmation.
import { useState } from "react"
import { Pressable, StyleSheet, Text, View } from "react-native"
import type { ScreenProps } from "../navigation"
import { products, useStore } from "../store"
import { Body, Button, colors, Field, Screen } from "../ui"

export function SignIn({ navigation }: ScreenProps<"SignIn">) {
  const { signIn } = useStore()
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [error, setError] = useState<string | null>(null)
  return (
    <Screen title="Sign in" scroll>
      <Field testID="email" label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" placeholder="you@example.com" />
      <Field testID="password" label="Password" value={password} onChangeText={setPassword} secureTextEntry placeholder="Password" />
      {error ? <Body testID="sign-in-error">{error}</Body> : null}
      <Button
        testID="sign-in"
        label="Sign in"
        onPress={() => {
          if (!email.includes("@") || password.length < 6) return setError("Enter your email and a password of 6+ characters")
          signIn(email)
          navigation.replace("Shop")
        }}
      />
    </Screen>
  )
}

function BasketButton({ onPress }: { onPress: () => void }) {
  const { count } = useStore()
  return (
    <Pressable testID="go-to-basket" accessibilityRole="button" onPress={onPress} hitSlop={8}>
      <Text style={shop.basket}>Basket ({count})</Text>
    </Pressable>
  )
}

export function Shop({ navigation }: ScreenProps<"Shop">) {
  const { user } = useStore()
  const [query, setQuery] = useState("")
  const [submitted, setSubmitted] = useState("")
  const results = products.filter((p) => p.name.toLowerCase().includes(submitted.trim().toLowerCase()))
  return (
    <Screen title="Shop" right={<BasketButton onPress={() => navigation.navigate("Basket")} />} scroll>
      <Body testID="greeting">Hi, {user ?? "guest"}</Body>
      <Field
        testID="search"
        label="Search"
        value={query}
        onChangeText={setQuery}
        returnKeyType="search"
        // The field's own text: state can lag a fast typist who presses Enter straight away.
        onSubmitEditing={(e) => setSubmitted(e.nativeEvent.text)}
        placeholder="Search products"
      />
      <Body testID="result-count">
        {results.length} {results.length === 1 ? "product" : "products"}
      </Body>
      {results.map((p) => (
        <Pressable
          key={p.id}
          testID={`product-${p.id}`}
          accessibilityRole="button"
          onPress={() => navigation.navigate("Product", { id: p.id })}
          style={({ pressed }) => [shop.card, pressed && { backgroundColor: colors.soft }]}
        >
          <Text style={shop.cardTitle}>{p.name}</Text>
          <Text style={shop.cardPrice}>£{p.price}</Text>
        </Pressable>
      ))}
    </Screen>
  )
}

function Options({ prefix, values, value, onChange }: { prefix: string; values: string[]; value: string | null; onChange: (v: string) => void }) {
  return (
    <View style={shop.options}>
      {values.map((v) => (
        <Pressable
          key={v}
          testID={`${prefix}-${v}`}
          accessibilityRole="button"
          accessibilityState={{ selected: value === v }}
          onPress={() => onChange(v)}
          style={[shop.option, value === v && shop.optionOn]}
        >
          <Text style={[shop.optionText, value === v && shop.optionTextOn]}>{v}</Text>
        </Pressable>
      ))}
    </View>
  )
}

export function Product({ route, navigation }: ScreenProps<"Product">) {
  const product = products.find((p) => p.id === route.params.id)!
  const { add } = useStore()
  const [size, setSize] = useState<string | null>(null)
  const [colour, setColour] = useState<string | null>(null)
  const [qty, setQty] = useState(1)
  return (
    <Screen title={product.name} right={<BasketButton onPress={() => navigation.navigate("Basket")} />} scroll>
      <Body>£{product.price}</Body>
      <Text style={shop.label}>Size</Text>
      <Options prefix="size" values={["S", "M", "L", "XL"]} value={size} onChange={setSize} />
      <Text style={shop.label}>Colour</Text>
      <Options prefix="colour" values={["Black", "White", "Blue"]} value={colour} onChange={setColour} />
      <View style={shop.qtyRow}>
        <Pressable testID="qty-minus" accessibilityRole="button" accessibilityLabel="Decrease quantity" onPress={() => setQty((q) => Math.max(1, q - 1))} style={shop.qtyButton}>
          <Text style={shop.qtyButtonText}>−</Text>
        </Pressable>
        <Body testID="qty">Qty {qty}</Body>
        <Pressable testID="qty-plus" accessibilityRole="button" accessibilityLabel="Increase quantity" onPress={() => setQty((q) => q + 1)} style={shop.qtyButton}>
          <Text style={shop.qtyButtonText}>+</Text>
        </Pressable>
      </View>
      <Button
        testID="add-to-basket"
        label="Add to basket"
        disabled={!size || !colour}
        onPress={() => {
          add({ product, size: size!, colour: colour!, qty })
          setQty(1)
        }}
      />
    </Screen>
  )
}

export function Basket({ navigation }: ScreenProps<"Basket">) {
  const { lines, total } = useStore()
  return (
    <Screen title="Basket" scroll>
      {lines.length === 0 ? <Body>Your basket is empty</Body> : null}
      {lines.map((l, i) => (
        <View key={i} testID={`line-${i}`} style={shop.card}>
          <Text style={shop.cardTitle}>{l.product.name}</Text>
          <Text style={shop.cardPrice}>
            Size {l.size} · {l.colour} · Qty {l.qty}
          </Text>
        </View>
      ))}
      <Body testID="total">Total £{total}</Body>
      <Button testID="checkout" label="Checkout" disabled={lines.length === 0} onPress={() => navigation.navigate("Checkout")} />
    </Screen>
  )
}

export function Checkout({ navigation }: ScreenProps<"Checkout">) {
  const { clear } = useStore()
  const [name, setName] = useState("")
  const [address, setAddress] = useState("")
  const [postcode, setPostcode] = useState("")
  const ready = name.trim() && address.trim() && postcode.trim()
  return (
    <Screen title="Checkout" scroll>
      <Field testID="name" label="Full name" value={name} onChangeText={setName} autoCapitalize="words" />
      <Field testID="address" label="Address" value={address} onChangeText={setAddress} />
      <Field testID="postcode" label="Postcode" value={postcode} onChangeText={setPostcode} autoCapitalize="characters" />
      <Button
        testID="place-order"
        label="Place order"
        disabled={!ready}
        onPress={() => {
          clear()
          navigation.replace("Confirmed", { orderNumber: "1001" })
        }}
      />
    </Screen>
  )
}

export function Confirmed({ route, navigation }: ScreenProps<"Confirmed">) {
  return (
    <Screen title="Thank you" back={false}>
      <Body testID="confirmation">Order confirmed</Body>
      <Body testID="order-number">Order #{route.params.orderNumber}</Body>
      <Button testID="done" label="Back to shop" variant="secondary" onPress={() => navigation.replace("Shop")} />
    </Screen>
  )
}

const shop = StyleSheet.create({
  basket: { fontSize: 15, color: colors.brand, fontWeight: "600" },
  card: { borderWidth: 1, borderColor: colors.line, borderRadius: 12, padding: 14, gap: 4 },
  cardTitle: { fontSize: 16, fontWeight: "600", color: colors.ink },
  cardPrice: { fontSize: 14, color: colors.muted },
  label: { fontSize: 13, color: colors.muted, marginTop: 4 },
  options: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  option: { minWidth: 56, height: 44, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  optionOn: { borderColor: colors.brand, backgroundColor: colors.soft },
  optionText: { fontSize: 15, color: colors.ink },
  optionTextOn: { color: colors.brand, fontWeight: "600" },
  qtyRow: { flexDirection: "row", alignItems: "center", gap: 16 },
  qtyButton: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  qtyButtonText: { fontSize: 22, color: colors.ink },
})
