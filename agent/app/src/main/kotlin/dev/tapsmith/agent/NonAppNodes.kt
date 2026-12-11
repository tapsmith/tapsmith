package dev.tapsmith.agent

import android.view.accessibility.AccessibilityWindowInfo

/**
 * What no user locator matches (PILOT-756, PILOT-830): the nodes on screen
 * that are not the app's own content.
 *
 * - The input method's window: the keyboard's keys, so a "Done" button
 *   beside an open keyboard is not ambiguous with its Done key.
 * - System UI's bars: the status bar (its clock and icons) and the
 *   navigation bar (its Back and Home) — System UI's own system windows that
 *   are bar-shaped (the display's full width or height, and thin) and
 *   neither focused nor active.
 * - A heads-up notification (PILOT-864, PILOT-1632): System UI draws it in
 *   its notification shade window, cut to the notification's bounds,
 *   neither focused nor active (measured on API 36), so a banner repeating
 *   the app's own text never makes an app locator ambiguous. Found with
 *   `device.notifications()` instead.
 *
 * Everything else stays matchable: a pulled-down notification shade or
 * quick settings panel (focused and active, measured on API 33 and 36, so it
 * matches after `device.openNotifications()`), the app's own overlay
 * windows and the system's error dialogs (not System UI's), and every other
 * app's window — a permission dialog is the permission controller's.
 * - The `@tapsmith/react-native` hooks marker, which exists only for Tapsmith
 *   to read from the hierarchy dump.
 *
 * The one place the agent decides it: [ElementFinder] drops candidates in an
 * excluded window or carrying the marker, and leaves the marker out of a
 * container's aggregated text; [HierarchyDumper] marks excluded windows' root
 * nodes `tapsmith-non-app="true"` so the trace viewer's matcher applies the
 * same rule (packages/tapsmith non-app-nodes.ts). The iOS agent has its own
 * (NonAppElements.swift). Kept free of Android framework calls so the host
 * tests can pin it.
 */
internal object NonAppNodes {
    /** `@tapsmith/react-native`'s marker prefix; pinned to the SDK's HOOKS_MARKER_PREFIX by non-app-nodes.test.ts. */
    const val HOOKS_MARKER_PREFIX = "tapsmith-hooks:"

    /** The package that owns the status bar, navigation bar and notification windows. */
    const val SYSTEM_UI_PACKAGE = "com.android.systemui"

    /**
     * The view id of System UI's notification list, in the window that shows
     * heads-up notifications and the pulled-down shade (AOSP since API 21).
     * Its windows have no accessibility title to tell them by.
     */
    const val NOTIFICATION_STACK_ID = "com.android.systemui:id/notification_stack_scroller"

    /** The dump attribute marking an excluded window's root node. */
    const val DUMP_ATTRIBUTE = "tapsmith-non-app"

    /** Whether a node with this text or content description is a hooks marker. */
    fun isHooksMarker(
        text: CharSequence?,
        contentDescription: CharSequence?,
    ): Boolean =
        text?.startsWith(HOOKS_MARKER_PREFIX) == true ||
            contentDescription?.startsWith(HOOKS_MARKER_PREFIX) == true

    /** A bar's thickness, at most, as a fraction of the display's other dimension. */
    private const val BAR_MAX_THICKNESS = 0.25

    /** A bar's length, at least, as a fraction of the display's dimension it spans. */
    private const val BAR_MIN_LENGTH = 0.9

    /**
     * Whether no locator matches anything in a window of [type]
     * (AccessibilityWindowInfo.TYPE_*) that is or isn't [focused] /
     * [active], with [bounds] on a display of [displayWidth] ×
     * [displayHeight], whose root node belongs to [packageName] and which
     * [holdsNotifications] (it holds [NOTIFICATION_STACK_ID]) — each read
     * only when it decides, as it costs a round-trip.
     *
     * Of System UI's windows that are not pulled down, a bar is excluded,
     * and so is one showing heads-up notifications: the notification shade's
     * window, cut to the notification. That one is shaped like a bar on a
     * phone held upright, but not on a turned or large screen, so it is told
     * by what it holds.
     */
    fun excludesWindow(
        type: Int,
        focused: Boolean,
        active: Boolean,
        bounds: HierarchyAttributes.Box,
        displayWidth: Int,
        displayHeight: Int,
        holdsNotifications: () -> Boolean = { false },
        packageName: () -> CharSequence?,
    ): Boolean =
        when (type) {
            AccessibilityWindowInfo.TYPE_INPUT_METHOD -> true
            AccessibilityWindowInfo.TYPE_SYSTEM ->
                !focused &&
                    !active &&
                    packageName()?.toString() == SYSTEM_UI_PACKAGE &&
                    (isBar(bounds, displayWidth, displayHeight) || holdsNotifications())
            else -> false
        }

    /** The selector scope of `device.notifications()`'s locators (PILOT-1632). */
    const val NOTIFICATIONS_SCOPE = "notifications"

    /**
     * Whether `device.notifications()`'s locators search a window of [type],
     * [focused] / [active] or not, whose root belongs to [packageName] and
     * which [holdsNotifications] (each read only when it decides): System
     * UI's window that shows notifications — the shade pulled down (focused
     * and active: the quick settings panel too), or heads-up notifications.
     * Its bars (the status and navigation bars) are not searched.
     */
    fun isNotificationsWindow(
        type: Int,
        focused: Boolean,
        active: Boolean,
        holdsNotifications: () -> Boolean,
        packageName: () -> CharSequence?,
    ): Boolean =
        type == AccessibilityWindowInfo.TYPE_SYSTEM &&
            packageName()?.toString() == SYSTEM_UI_PACKAGE &&
            (focused || active || holdsNotifications())

    /** The selector scope of `device.systemAlert()`'s locators (PILOT-1379). */
    const val SYSTEM_ALERT_SCOPE = "systemAlert"

    /**
     * The packages whose windows are the system's own dialogs: the permission
     * controller's runtime permission dialog (AOSP's and Google's), and the
     * framework's (`android`: an app-not-responding or crash dialog).
     */
    val SYSTEM_DIALOG_PACKAGES: Set<String> =
        setOf("com.google.android.permissioncontroller", "com.android.permissioncontroller", "android")

    /**
     * Whether `device.systemAlert()`'s locators search a window of [type]
     * whose root belongs to [packageName] (read only when it decides): a
     * window over the app that is neither the app's, System UI's, nor one no
     * locator searches ([excluded]) — the permission controller's runtime
     * permission dialog, a system error dialog. With no known app under test
     * ([targetPackage] null) "not the app's" can't be told, so only the
     * system's own dialogs ([SYSTEM_DIALOG_PACKAGES]) are; of system-type
     * windows, only theirs ever are.
     */
    fun isSystemAlertWindow(
        type: Int,
        excluded: Boolean,
        targetPackage: String?,
        packageName: () -> CharSequence?,
    ): Boolean {
        if (excluded) return false
        if (type != AccessibilityWindowInfo.TYPE_APPLICATION && type != AccessibilityWindowInfo.TYPE_SYSTEM) return false
        val pkg = packageName()?.toString() ?: return false
        // A system-type window is a dialog only when the system's own (a
        // crash or not-responding dialog): a large screen's taskbar is the
        // launcher's system window, and holds app icons and Back/Home.
        if (type == AccessibilityWindowInfo.TYPE_SYSTEM || targetPackage.isNullOrEmpty()) return pkg in SYSTEM_DIALOG_PACKAGES
        return pkg != SYSTEM_UI_PACKAGE && pkg != targetPackage
    }

    /**
     * Whether a window of [type], [focused] / [active] or not, whose root
     * belongs to [packageName] and which [holdsNotifications], is the
     * notification shade pulled down: System UI's notification window while
     * it has focus (a heads-up notification never does).
     */
    fun isPulledDownShade(
        type: Int,
        focused: Boolean,
        active: Boolean,
        holdsNotifications: () -> Boolean,
        packageName: () -> CharSequence?,
    ): Boolean =
        type == AccessibilityWindowInfo.TYPE_SYSTEM &&
            (focused || active) &&
            packageName()?.toString() == SYSTEM_UI_PACKAGE &&
            holdsNotifications()

    /** Most Back presses [closeShade] sends before it gives up: one closes quick settings, the next the shade. */
    const val MAX_SHADE_BACK_PRESSES = 3

    /**
     * Close a pulled-down notification shade ([isPulledDownShade]) while
     * [isOpen] says it is. With System UI's own dismiss action
     * ([dismissClosesAll], API 31+) one [press] closes it; with Back (below
     * API 31) a press with quick settings expanded only collapses them, so
     * [settle], re-check and press again, at most [MAX_SHADE_BACK_PRESSES]
     * times, and never once the shade is closed (a further Back would
     * navigate the app). [checkpoint] runs before every press, so a cancelled
     * command sends none. Returns the number of presses sent.
     */
    fun closeShade(
        dismissClosesAll: Boolean,
        isOpen: () -> Boolean,
        checkpoint: () -> Unit,
        press: () -> Unit,
        settle: () -> Unit,
    ): Int {
        val maxPresses = if (dismissClosesAll) 1 else MAX_SHADE_BACK_PRESSES
        var presses = 0
        while (presses < maxPresses) {
            if (presses > 0) settle()
            if (!isOpen()) break
            checkpoint()
            press()
            presses++
        }
        return presses
    }

    /** Whether [b] spans the display's full width and is thin (a top or bottom bar), or its full height and is narrow (a side bar). */
    fun isBar(
        b: HierarchyAttributes.Box,
        displayWidth: Int,
        displayHeight: Int,
    ): Boolean {
        if (displayWidth <= 0 || displayHeight <= 0) return false
        val width = b.right - b.left
        val height = b.bottom - b.top
        if (width <= 0 || height <= 0) return false
        val horizontal = width >= displayWidth * BAR_MIN_LENGTH && height <= displayHeight * BAR_MAX_THICKNESS
        val vertical = height >= displayHeight * BAR_MIN_LENGTH && width <= displayWidth * BAR_MAX_THICKNESS
        return horizontal || vertical
    }
}
