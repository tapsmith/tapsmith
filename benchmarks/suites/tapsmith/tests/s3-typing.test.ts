import { expect, test } from "tapsmith"

// 50 characters.
const TEXT = "The quick brown fox jumps over the lazy dog 1234567"

test("S3 type 50 characters", async ({ device }) => {
  await device.getByTestId("open-s3").tap()
  await device.getByTestId("text-input").type(TEXT)
  await expect(device.getByText(`You typed: ${TEXT}`)).toBeVisible()
})
