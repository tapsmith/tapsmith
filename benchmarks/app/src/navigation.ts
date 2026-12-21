import type { NativeStackScreenProps } from "@react-navigation/native-stack"

export type RootStackParamList = {
  Hub: undefined
  Counter: undefined
  TextEntry: undefined
  LongList: undefined
  NavTabs: undefined
  Level: { n: number }
  Async: undefined
  Permission: undefined
  Carousel: undefined
  Toast: undefined
  Keyboard: undefined
  LateOverlay: undefined
  Pin: undefined
  SignIn: undefined
  Shop: undefined
  Product: { id: string }
  Basket: undefined
  Checkout: undefined
  Confirmed: { orderNumber: string }
}

export type ScreenProps<T extends keyof RootStackParamList> = NativeStackScreenProps<RootStackParamList, T>
