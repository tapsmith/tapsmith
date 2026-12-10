import { Device } from "tapsmith"

export class CoversScreen {
  constructor(private device: Device) {}

  get counts() { return this.device.getByTestId("covers-counts") }

  get loadBrieflyButton() { return this.device.getByRole("button", { name: "Load briefly" }) }
  get keepLoadingButton() { return this.device.getByRole("button", { name: "Keep loading" }) }
  get stopLoadingButton() { return this.device.getByRole("button", { name: "Stop loading" }) }

  get behindLoading() { return this.device.getByRole("button", { name: "Behind loading" }) }
  get loadingOverlay() { return this.device.getByTestId("loading-overlay") }
  /** A text field under a second loading overlay, shown with the first. */
  get fieldBehindLoading() { return this.device.getByRole("textfield", { name: "Field behind loading" }) }

  get loadKeypadButton() { return this.device.getByRole("button", { name: "Load keypad" }) }
  get keepKeypadLoadingButton() { return this.device.getByRole("button", { name: "Keep keypad loading" }) }
  /** A see-through overlay with a spinner over the keypad, laid over it from above the keys (iOS lists it first). */
  get keypadOverlay() { return this.device.getByTestId("keypad-loading-overlay") }
  get typed() { return this.device.getByTestId("keypad-typed") }
  key(k: string) { return this.device.getByTestId(`key-${k}`) }
}
