import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

const TEXT = "The quick brown fox jumps over the lazy dog 1234567"

test("S3 type 50 characters", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-s3").tap()
  await screen.getByTestId("text-input").fill(TEXT)
  await expect(screen.getByText(`You typed: ${TEXT}`)).toBeVisible()
})
