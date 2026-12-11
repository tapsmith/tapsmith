// In-memory app state for the J1 journey. Nothing persists, so a relaunch starts from scratch.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react"

export type Product = { id: string; name: string; price: number; category: string }

export const products: Product[] = [
  { id: "city-sneaker", name: "City Sneaker", price: 89, category: "sneaker" },
  { id: "trail-sneaker", name: "Trail Sneaker", price: 119, category: "sneaker" },
  { id: "court-sneaker", name: "Court Sneaker", price: 79, category: "sneaker" },
  { id: "knit-sneaker", name: "Knit Sneaker", price: 99, category: "sneaker" },
  { id: "retro-sneaker", name: "Retro Sneaker", price: 95, category: "sneaker" },
  { id: "slip-on-sneaker", name: "Slip-on Sneaker", price: 69, category: "sneaker" },
  { id: "rain-jacket", name: "Rain Jacket", price: 140, category: "jacket" },
  { id: "denim-jacket", name: "Denim Jacket", price: 110, category: "jacket" },
  { id: "wool-scarf", name: "Wool Scarf", price: 35, category: "scarf" },
  { id: "canvas-tote", name: "Canvas Tote", price: 25, category: "bag" },
  { id: "day-pack", name: "Day Pack", price: 75, category: "bag" },
  { id: "beanie", name: "Beanie", price: 22, category: "hat" },
]

export type Line = { product: Product; size: string; colour: string; qty: number }

type Store = {
  user: string | null
  signIn: (email: string) => void
  lines: Line[]
  add: (line: Line) => void
  count: number
  total: number
  clear: () => void
}

const StoreContext = createContext<Store | null>(null)

export function StoreProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<string | null>(null)
  const [lines, setLines] = useState<Line[]>([])
  const value = useMemo<Store>(
    () => ({
      user,
      signIn: () => setUser("Alex"),
      lines,
      add: (line) => setLines((ls) => [...ls, line]),
      count: lines.reduce((n, l) => n + l.qty, 0),
      total: lines.reduce((n, l) => n + l.qty * l.product.price, 0),
      clear: () => setLines([]),
    }),
    [user, lines],
  )
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>
}

export function useStore() {
  const store = useContext(StoreContext)
  if (!store) throw new Error("useStore outside StoreProvider")
  return store
}
