package dev.tapsmith.agent

import android.view.accessibility.AccessibilityWindowInfo
import dev.tapsmith.agent.HierarchyAttributes.Box
import org.junit.Assert.assertEquals
import org.junit.Test

/** What no locator matches on Android (PILOT-756, PILOT-830). */
class NonAppNodesTest {
    private val systemUi = NonAppNodes.SYSTEM_UI_PACKAGE
    private val marker = "tapsmith-hooks:1;epoch=3;nav=2;boot=c0ffee42;url=myapp:///"

    // A 1080 x 2400 portrait display, and windows on it (measured on API 36).
    private val statusBar = Box(0, 0, 1080, 63)
    private val navBar = Box(0, 2274, 1080, 2400)
    private val landscapeNavBar = Box(2274, 0, 2400, 1080)
    private val fullScreen = Box(0, 0, 1080, 2400)
    private val keyboard = Box(0, 1517, 1080, 2400)

    private fun excludes(
        type: Int,
        bounds: Box,
        focused: Boolean = false,
        active: Boolean = false,
        packageName: String? = systemUi,
        displayWidth: Int = 1080,
        displayHeight: Int = 2400,
        holdsNotifications: Boolean = false,
    ) = NonAppNodes.excludesWindow(type, focused, active, bounds, displayWidth, displayHeight, { holdsNotifications }) { packageName }

    @Test
    fun `the input method window never matches, focused or not`() {
        assertEquals(
            true,
            excludes(AccessibilityWindowInfo.TYPE_INPUT_METHOD, keyboard, packageName = "com.google.android.inputmethod.latin"),
        )
        assertEquals(true, excludes(AccessibilityWindowInfo.TYPE_INPUT_METHOD, keyboard, focused = true, active = true))
    }

    @Test
    fun `the status and navigation bars never match`() {
        assertEquals(true, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, statusBar))
        assertEquals(true, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, navBar))
        assertEquals(true, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, landscapeNavBar, displayWidth = 2400, displayHeight = 1080))
    }

    @Test
    fun `a pulled-down notification shade (a focused, active system window) matches`() {
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, fullScreen, focused = true, active = true))
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, fullScreen, active = true))
    }

    // The notification shade's window cut to a heads-up notification, as
    // measured on API 36 (PILOT-864): bar-shaped upright, not when turned.
    private val headsUp = Box(42, 0, 1038, 375)

    @Test
    fun `a heads-up notification never matches an app locator, upright or turned`() {
        assertEquals(true, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, headsUp, holdsNotifications = true))
        assertEquals(
            true,
            excludes(
                AccessibilityWindowInfo.TYPE_SYSTEM,
                Box(600, 0, 1800, 500),
                displayWidth = 2400,
                displayHeight = 1080,
                holdsNotifications = true,
            ),
        )
        // Pulled down, the shade is focused and active, and matches.
        assertEquals(
            false,
            excludes(AccessibilityWindowInfo.TYPE_SYSTEM, fullScreen, focused = true, active = true, holdsNotifications = true),
        )
        // Another package's window is not System UI's.
        assertEquals(
            false,
            excludes(AccessibilityWindowInfo.TYPE_SYSTEM, fullScreen, packageName = "com.example.app", holdsNotifications = true),
        )
    }

    @Test
    fun `a System UI window that is neither a bar nor notifications matches`() {
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, fullScreen))
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, Box(0, 63, 1080, 700)))
    }

    // device.notifications() (PILOT-1632): which windows its locators search.
    private fun notificationsWindow(
        holdsNotifications: Boolean,
        focused: Boolean = false,
        active: Boolean = false,
        type: Int = AccessibilityWindowInfo.TYPE_SYSTEM,
        packageName: String? = systemUi,
    ) = NonAppNodes.isNotificationsWindow(type, focused, active, { holdsNotifications }) { packageName }

    @Test
    fun `notifications search System UI's notification window, pulled down or showing a heads-up notification`() {
        assertEquals(true, notificationsWindow(holdsNotifications = true))
        assertEquals(true, notificationsWindow(holdsNotifications = true, focused = true, active = true))
        // Pulled down: the quick settings panel too.
        assertEquals(true, notificationsWindow(holdsNotifications = false, focused = true, active = true))
        // The status and navigation bars.
        assertEquals(false, notificationsWindow(holdsNotifications = false))
    }

    @Test
    fun `the shade is pulled down when System UI's notification window has focus`() {
        val shade = { focused: Boolean, active: Boolean, holds: Boolean, pkg: String? ->
            NonAppNodes.isPulledDownShade(AccessibilityWindowInfo.TYPE_SYSTEM, focused, active, { holds }) { pkg }
        }
        assertEquals(true, shade(true, true, true, systemUi))
        assertEquals(true, shade(false, true, true, systemUi))
        // A heads-up notification: the same window, not focused.
        assertEquals(false, shade(false, false, true, systemUi))
        // A focused System UI dialog with no notification list (the power menu).
        assertEquals(false, shade(true, true, false, systemUi))
        assertEquals(false, shade(true, true, true, "com.example.app"))
        assertEquals(
            false,
            NonAppNodes.isPulledDownShade(AccessibilityWindowInfo.TYPE_APPLICATION, true, true, { true }) { systemUi },
        )
    }

    @Test
    fun `notifications never search the app, another package, or the keyboard`() {
        assertEquals(false, notificationsWindow(true, packageName = "com.example.app"))
        assertEquals(false, notificationsWindow(true, packageName = null))
        assertEquals(false, notificationsWindow(true, focused = true, type = AccessibilityWindowInfo.TYPE_APPLICATION))
        assertEquals(false, notificationsWindow(true, type = AccessibilityWindowInfo.TYPE_INPUT_METHOD))
    }

    @Test
    fun `application windows match, the app's own and another package's (a permission dialog)`() {
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_APPLICATION, fullScreen, packageName = "com.example.app"))
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_APPLICATION, statusBar))
    }

    @Test
    fun `bar-shaped system windows System UI does not own match - the app's overlay, the system's error dialogs`() {
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, statusBar, packageName = "com.example.app"))
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, statusBar, packageName = "android"))
        assertEquals(false, excludes(AccessibilityWindowInfo.TYPE_SYSTEM, statusBar, packageName = null))
    }

    @Test
    fun `a window with no size or an unknown display is not a bar`() {
        assertEquals(false, NonAppNodes.isBar(Box(0, 0, 0, 0), 1080, 2400))
        assertEquals(false, NonAppNodes.isBar(statusBar, 0, 0))
    }

    @Test
    fun `the hooks marker is recognised by its text or content description`() {
        assertEquals(true, NonAppNodes.isHooksMarker(marker, null))
        assertEquals(true, NonAppNodes.isHooksMarker(null, marker))
        assertEquals(false, NonAppNodes.isHooksMarker("Meeting at 10:06", ""))
        assertEquals(false, NonAppNodes.isHooksMarker("see tapsmith-hooks:1", null))
        assertEquals(false, NonAppNodes.isHooksMarker(null, null))
    }

    // device.systemAlert() (PILOT-1379): which windows its locators search.
    private fun alertWindow(
        type: Int,
        packageName: String?,
        excluded: Boolean = false,
        target: String? = "com.example.app",
    ) = NonAppNodes.isSystemAlertWindow(type, excluded, target) { packageName }

    @Test
    fun `the permission controller's dialog is the system alert`() {
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.google.android.permissioncontroller"))
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.android.permissioncontroller"))
        // A system error dialog (owned by `android`) too.
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "android"))
    }

    @Test
    fun `the app's own windows, System UI's and the excluded ones are not`() {
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.example.app"))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_SYSTEM, systemUi))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_INPUT_METHOD, "com.google.android.inputmethod.latin"))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.other", excluded = true))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, "com.other"))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, null))
    }

    @Test
    fun `a large screen's taskbar, the launcher's system window, is not`() {
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_SYSTEM, "com.google.android.apps.nexuslauncher"))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_SYSTEM, "com.android.launcher3"))
        // The system's own error dialog still is.
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_SYSTEM, "android"))
    }

    @Test
    fun `without a known app, only the system's own dialogs are`() {
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.google.android.permissioncontroller", target = null))
        assertEquals(true, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "android", target = null))
        // The app on screen, whichever it is, is not.
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.example.app", target = null))
        assertEquals(false, alertWindow(AccessibilityWindowInfo.TYPE_APPLICATION, "com.example.app", target = ""))
    }

    @Test
    fun `a scoped find searches only the windows read as the alert's`() {
        val search = ElementFinder.searchOnly(setOf(7))
        assertEquals(false, 7 in search)
        // Any other window is not searched, one read before the walk's included.
        assertEquals(true, 3 in search)
        assertEquals(true, 42 in search)
        assertEquals(true, 1 in ElementFinder.searchOnly(emptySet()))
    }

    // closeShade: a pulled-down shade left by a test (PILOT-1632).

    private fun closeShade(
        dismissClosesAll: Boolean,
        openStates: List<Boolean>,
        cancelled: Boolean = false,
    ): Pair<Int, Int> {
        var reads = 0
        var sent = 0
        val presses =
            NonAppNodes.closeShade(
                dismissClosesAll,
                isOpen = { openStates.getOrElse(reads++) { openStates.last() } },
                checkpoint = { if (cancelled) throw CommandCancelledException("cancelled") },
                press = { sent++ },
                settle = {},
            )
        assertEquals(sent, presses)
        return presses to reads
    }

    @Test
    fun closeShadeSendsNothingWhenTheShadeIsClosed() {
        assertEquals(0 to 1, closeShade(dismissClosesAll = false, openStates = listOf(false)))
        assertEquals(0 to 1, closeShade(dismissClosesAll = true, openStates = listOf(false)))
    }

    @Test
    fun closeShadeDismissesOnceOnApi31Plus() {
        assertEquals(1 to 1, closeShade(dismissClosesAll = true, openStates = listOf(true)))
    }

    @Test
    fun closeShadePressesBackOnceWhenOneBackClosesIt() {
        assertEquals(1 to 2, closeShade(dismissClosesAll = false, openStates = listOf(true, false)))
    }

    @Test
    fun closeShadePressesBackAgainWhenQuickSettingsWereExpanded() {
        // The first Back only collapses quick settings; the shade is still down.
        assertEquals(2 to 3, closeShade(dismissClosesAll = false, openStates = listOf(true, true, false)))
    }

    @Test
    fun closeShadeStopsAfterABoundedNumberOfBackPresses() {
        val (presses, reads) = closeShade(dismissClosesAll = false, openStates = listOf(true))
        assertEquals(NonAppNodes.MAX_SHADE_BACK_PRESSES, presses)
        assertEquals(NonAppNodes.MAX_SHADE_BACK_PRESSES, reads)
    }

    @Test
    fun closeShadeSendsNothingOnceItsCommandIsCancelled() {
        for (dismissClosesAll in listOf(true, false)) {
            var sent = 0
            try {
                NonAppNodes.closeShade(
                    dismissClosesAll,
                    isOpen = { true },
                    checkpoint = { throw CommandCancelledException("cancelled") },
                    press = { sent++ },
                    settle = {},
                )
                throw AssertionError("expected CommandCancelledException")
            } catch (_: CommandCancelledException) {
            }
            assertEquals(0, sent)
        }
    }
}
