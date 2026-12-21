import { id, see, tap, text } from "./helpers.js"

describe("S5", () => {
  it("tab switches and push/pop", async () => {
    await tap(id("open-s5"))
    for (const tab of ["Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta"]) {
      await tap(id(`tab-${tab.toLowerCase()}`))
      await see(text(`Tab: ${tab}`))
    }
    for (let n = 1; n <= 5; n++) {
      await tap(id(`push-level-${n}`))
      await see(text(`Level ${n}`))
    }
    for (let n = 4; n >= 1; n--) {
      await tap(id("back"))
      await see(text(`Level ${n}`))
    }
    await tap(id("back"))
    await see(text("Tab: Beta"))
  })
})
