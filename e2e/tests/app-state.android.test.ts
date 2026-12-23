import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { describe, expect, type Device } from "tapsmith"
import { test } from "../fixtures.js"

const PKG = "dev.tapsmith.testapp"
const SECRET = "secret-123"

// ─── Android: what restoreAppState makes of the archive it is given ───
// The state is a value in expo-secure-store: its ciphertext is in the app's
// data directory, and its key in the Android Keystore, which the archive
// carries separately when adbd runs as root (as it does here).

async function openSecretScreen(device: Device) {
  await device.launchApp(PKG)
  await device.openDeepLink("tapsmithtest:///keychain")
  await expect(device.getByText("Keychain", { exact: true }).first()).toBeVisible()
}

async function saveSecret(device: Device) {
  await openSecretScreen(device)
  await device.getByTestId("keychain-input").clearAndType(SECRET)
  await device.hideKeyboard()
  await device.getByTestId("keychain-save-button").tap()
  await expect(device.getByTestId("keychain-status")).toHaveText("Saved")
}

async function expectSecret(device: Device, value: string) {
  await openSecretScreen(device)
  await device.getByTestId("keychain-load-button").tap()
  await expect(device.getByTestId("keychain-status")).toHaveText("Loaded")
  await expect(device.getByTestId("keychain-value")).toHaveText(value)
}

/** Where a test keeps an archive. Removed after it: archives hold credentials. */
function archivePath(name: string): string {
  return path.join(process.cwd(), "tapsmith-results", `${name}-${process.pid}.tar.gz`)
}

/**
 * Copy a tar.gz, giving every entry to app `appId` (uid 10000 + appId), as if
 * another device had saved it. The names matter as much as the numbers: the
 * device's tar looks the owner up by name first.
 */
function giveArchiveToApp(appId: number, from: string, to: string): void {
  const tar = zlib.gunzipSync(fs.readFileSync(from))
  const octal = (10_000 + appId).toString(8).padStart(7, "0") + "\0"
  const name = `u0_a${appId}`.padEnd(32, "\0")
  let entries = 0
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; entries++) {
    const size = parseInt(tar.toString("latin1", at + 124, at + 136), 8)
    tar.write(octal, at + 108, "latin1")
    tar.write(octal, at + 116, "latin1")
    tar.write(name, at + 265, "latin1")
    tar.write(name, at + 297, "latin1")
    // The checksum is summed with its own field read as spaces.
    tar.write(" ".repeat(8), at + 148, "latin1")
    let sum = 0
    for (let i = at; i < at + 512; i++) sum += tar[i]
    tar.write(sum.toString(8).padStart(6, "0") + "\0 ", at + 148, "latin1")
    at += 512 + Math.ceil(size / 512) * 512
  }
  expect(entries).toBeGreaterThan(1)
  fs.writeFileSync(to, zlib.gzipSync(tar))
}

describe("restoreAppState on Android", () => {
  test.use({ timeout: 180_000 })

  test("restores an archive whose files belong to another uid", async ({ device }) => {
    const saved = archivePath("own-uid")
    const foreign = archivePath("other-uid")
    try {
      await saveSecret(device)
      await device.saveAppState(PKG, saved)
      // An app id no app on the emulator has.
      giveArchiveToApp(9_999, saved, foreign)

      // Deletes the Keystore key too: the archive has to bring it back.
      await device.clearAppData(PKG)
      await expectSecret(device, "(empty)")

      await device.restoreAppState(PKG, foreign)
      await expectSecret(device, SECRET)
    } finally {
      fs.rmSync(saved, { force: true })
      fs.rmSync(foreign, { force: true })
    }
  })

  test("refuses a damaged archive and keeps the app's data", async ({ device }) => {
    const saved = archivePath("whole")
    const cut = archivePath("cut-short")
    try {
      await saveSecret(device)
      await device.saveAppState(PKG, saved)
      const bytes = fs.readFileSync(saved)
      fs.writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)))

      const error = await device.restoreAppState(PKG, cut).then(() => undefined, (e: Error) => e)
      expect(error?.message).toContain(path.basename(cut))
      await expectSecret(device, SECRET)
    } finally {
      fs.rmSync(saved, { force: true })
      fs.rmSync(cut, { force: true })
    }
  })
})
