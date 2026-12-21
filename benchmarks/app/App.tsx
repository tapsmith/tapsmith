import { NavigationContainer } from "@react-navigation/native"
import { createNativeStackNavigator } from "@react-navigation/native-stack"
import { StatusBar } from "expo-status-bar"
import { SafeAreaProvider } from "react-native-safe-area-context"
import type { RootStackParamList } from "./src/navigation"
import { Hub } from "./src/screens/Hub"
import { Basket, Checkout, Confirmed, Product, Shop, SignIn } from "./src/screens/Shop"
import { Async, Counter, Level, LongList, NavTabs, Permission, TextEntry } from "./src/screens/Speed"
import { Carousel, Keyboard, LateOverlay, Pin, Toast } from "./src/screens/Stress"
import { StoreProvider } from "./src/store"

const Stack = createNativeStackNavigator<RootStackParamList>()

export default function App() {
  return (
    <SafeAreaProvider>
      <StoreProvider>
        <NavigationContainer>
          <StatusBar style="dark" />
          <Stack.Navigator screenOptions={{ headerShown: false }}>
            <Stack.Screen name="Hub" component={Hub} />
            <Stack.Screen name="Counter" component={Counter} />
            <Stack.Screen name="TextEntry" component={TextEntry} />
            <Stack.Screen name="LongList" component={LongList} />
            <Stack.Screen name="NavTabs" component={NavTabs} />
            <Stack.Screen name="Level" component={Level} />
            <Stack.Screen name="Async" component={Async} />
            <Stack.Screen name="Permission" component={Permission} />
            <Stack.Screen name="Carousel" component={Carousel} />
            <Stack.Screen name="Toast" component={Toast} />
            <Stack.Screen name="Keyboard" component={Keyboard} />
            <Stack.Screen name="LateOverlay" component={LateOverlay} />
            <Stack.Screen name="Pin" component={Pin} />
            <Stack.Screen name="SignIn" component={SignIn} />
            <Stack.Screen name="Shop" component={Shop} />
            <Stack.Screen name="Product" component={Product} />
            <Stack.Screen name="Basket" component={Basket} />
            <Stack.Screen name="Checkout" component={Checkout} />
            <Stack.Screen name="Confirmed" component={Confirmed} />
          </Stack.Navigator>
        </NavigationContainer>
      </StoreProvider>
    </SafeAreaProvider>
  )
}
