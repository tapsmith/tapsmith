import { Device } from "tapsmith"

export class TypingScreen {
  constructor(private device: Device) {}

  /** A controlled field whose change handler holds the JavaScript thread (PILOT-1012). */
  get slowInput() { return this.device.getByRole("textfield", { name: "Slow input" }) }
  /** What the slow field holds, as `slow=<value>`. */
  get slowValue() { return this.device.getByTestId("typing-slow-value") }
  /** Drops the second key of the first text typed into it, once per visit (an iPad field just focused). */
  get lossyInput() { return this.device.getByRole("textfield", { name: "Lossy input" }) }
  /** What the lossy field holds, as `lossy=<value>`. */
  get lossyValue() { return this.device.getByTestId("typing-lossy-value") }
  /** How many keys the lossy field has dropped, as `drops=<n>`. */
  get lossyDrops() { return this.device.getByTestId("typing-lossy-drops") }
  /** Starts out holding "old", and selects its text as it takes the focus. */
  get selectInput() { return this.device.getByRole("textfield", { name: "Select-on-focus input" }) }
  /** What the select-on-focus field holds, as `select=<value>`. */
  get selectValue() { return this.device.getByTestId("typing-select-value") }
  /** Keeps digits only, with a dash after the third, as an input mask does. */
  get formattedInput() { return this.device.getByRole("textfield", { name: "Formatted input" }) }
  /** What the formatted field holds, as `fmt=<value>`. */
  get formattedValue() { return this.device.getByTestId("typing-formatted-value") }
  /** Removed once it holds four characters, as a code field that submits itself is. */
  get vanishingInput() { return this.device.getByRole("textfield", { name: "Vanishing input" }) }
  /** What the vanishing field held, as `vanish=<value>`. */
  get vanishingValue() { return this.device.getByTestId("typing-vanishing-value") }
  /** Swaps its 2nd and 3rd characters the first time it holds three, once per visit (typing-repair screen, PILOT-1545). */
  get scramblingInput() { return this.device.getByRole("textfield", { name: "Scrambling input" }) }
  /** What the scrambling field holds, as `scramble=<value>`. */
  get scramblingValue() { return this.device.getByTestId("typing-scrambling-value") }
  /** How many times the scrambling field scrambled, as `scrambles=<n>`. */
  get scramblingCount() { return this.device.getByTestId("typing-scrambling-count") }
  /** Puts its text back 100 ms after it is first emptied, once per visit (typing-repair screen, PILOT-1545). */
  get echoingInput() { return this.device.getByRole("textfield", { name: "Echoing input" }) }
  /** What the echoing field holds, as `echo=<value>`. */
  get echoingValue() { return this.device.getByTestId("typing-echoing-value") }
  /** How many times the echoing field put its text back, as `echoes=<n>`. */
  get echoingCount() { return this.device.getByTestId("typing-echoing-count") }
  /** A controlled field that does nothing unusual (typing-repair screen). */
  get plainInput() { return this.device.getByRole("textfield", { name: "Plain input" }) }
  /** What the plain field holds, as `plain=<value>`. */
  get plainValue() { return this.device.getByTestId("typing-plain-value") }
  get secureInput() { return this.device.getByTestId("typing-secure-input") }
  /** How many characters the secure field holds, as `secure=<length>`. */
  get secureLength() { return this.device.getByTestId("typing-secure-length") }
  /** The first of the one-digit code boxes, which move the focus on by themselves. */
  get firstCodeBox() { return this.device.getByTestId("typing-code-1") }
  /** What the code boxes hold, as `code=<digits>`. */
  get codeValue() { return this.device.getByTestId("typing-code-value") }
  /** The first of the code boxes that move the focus on half a second after each digit. */
  get firstSlowCodeBox() { return this.device.getByTestId("typing-slow-code-1") }
  /** What the slow code boxes hold, as `slowcode=<digits>`. */
  get slowCodeValue() { return this.device.getByTestId("typing-slow-code-value") }
  /** Starts out holding a value wider than it is (typing-prefilled screen, PILOT-1653). */
  get prefilledInput() { return this.device.getByRole("textfield", { name: "Prefilled input" }) }
  /** What the prefilled field holds, as `prefilled=<value>`. */
  get prefilledValue() { return this.device.getByTestId("typing-prefilled-value") }
  /** A multi-line field that starts out holding three lines (typing-prefilled screen). */
  get prefilledNotes() { return this.device.getByTestId("typing-prefilled-notes") }
  /** What the notes hold, each line break shown as "|", as `notes=<value>`. */
  get prefilledNotesValue() { return this.device.getByTestId("typing-prefilled-notes-value") }
  /** A number-pad field that starts out holding a long number (typing-prefilled screen). */
  get prefilledDigits() { return this.device.getByTestId("typing-prefilled-digits") }
  /** What the digits field holds, as `digits=<value>`. */
  get prefilledDigitsValue() { return this.device.getByTestId("typing-prefilled-digits-value") }
  /** Holds "1" and selects it as it takes the focus (typing-prefilled screen, PILOT-1653). */
  get quantityInput() { return this.device.getByTestId("typing-quantity-input") }
  /** What the quantity field holds, as `quantity=<value>`. */
  get quantityValue() { return this.device.getByTestId("typing-quantity-value") }
}
