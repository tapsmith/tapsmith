package dev.tapsmith.agent

/**
 * "Has the app drawn real content yet?" — the `waitForAppReady` command
 * (PILOT-976).
 *
 * After a cold launch a React Native app's window exists, and the session's
 * own checks pass, seconds before its JS bundle has rendered anything; a deep
 * link or hooks-marker read sent into that gap is lost. The daemon and the
 * SDK used to answer this by pulling a full hierarchy dump every 250-500 ms,
 * and one dump alone costs 1-3 s on a cold software-GPU emulator. This walks
 * the live window roots instead and stops at the first node of the package
 * that carries text or a content description: the same verdict as the
 * dump-based check (`android_hierarchy_has_rendered_content` in the daemon),
 * which looks for a `package="…"` node with a non-empty `text` or
 * `content-desc`, but without serialising, and polled every
 * [POLL_INTERVAL_MS].
 *
 * Like the dump, it skips a subtree whose root is not visible to the user
 * (UIAutomator's dumper leaves those out), and reads a window root whatever
 * its visibility. The hooks marker is a description, so it counts, as it did.
 *
 * A node of the system permission prompt also counts: the touch-modal prompt
 * hides the app's own windows from accessibility, and an app that asks for a
 * permission as it starts is up (the daemon's dump check does the same).
 *
 * A first screen with no text or description at all (an image-only splash, a
 * canvas, a game) never gives that answer, so [await] also ends on a screen
 * that has drawn something and stopped changing (PILOT-1564): once
 * [STILL_MIN_MS] have passed, the app's own nodes holding the same classes,
 * bounds and child counts for [STILL_FOR_MS]. "Drawn something" is a leaf
 * that is not a bare layout container (an image, a custom view, a surface)
 * nor the window's own system-bar backgrounds:
 * a React Native app whose bundle is still loading shows only empty layouts
 * (a FrameLayout chain ending in an empty ViewGroup), as still as a finished
 * screen, and a deep link or hooks read sent then would be lost. A screen
 * whose nodes keep moving keeps the wait on content. A React Native app never
 * ends on a still screen (the caller says which apps are): while its bundle
 * loads it can also show a native splash image (react-native-splash-screen's
 * dialog, a hand-made splash view), drawn and still, with nothing yet to take
 * the link.
 *
 * Plain Kotlin over [Node], for the JVM unit tests; [AppReadinessProbe]
 * adapts the accessibility tree.
 */
object AppReadiness {
    /** Pause between checks. A check of a not-yet-rendered app reads a small tree. */
    const val POLL_INTERVAL_MS = 50L

    /** Nodes one check may read before it reports "not yet", so a huge tree
     *  without text cannot turn a check into a long accessibility walk. */
    const val MAX_NODES_PER_CHECK = 5_000

    /** How long a wait runs before a still screen can end it. */
    const val STILL_MIN_MS = 1_000L

    /** How long the app's nodes must stay the same for the screen to count as still. */
    const val STILL_FOR_MS = 500L

    /** The plain views a window's decor draws behind the status and navigation bars. */
    private val SYSTEM_BAR_BACKGROUNDS = setOf("android:id/statusBarBackground", "android:id/navigationBarBackground")

    /** Packages of Android's runtime-permission prompt. */
    private val PERMISSION_PROMPT_PACKAGES =
        setOf("com.android.permissioncontroller", "com.google.android.permissioncontroller")

    /** The parts of an accessibility node the check reads. */
    interface Node {
        val packageName: CharSequence?
        val text: CharSequence?
        val contentDescription: CharSequence?
        val isVisibleToUser: Boolean
        val className: CharSequence?

        /** The view's resource name (`android:id/statusBarBackground`), if it has one. */
        val viewId: String?

        /** Bounds on screen, as `[left, top, right, bottom]`. */
        val bounds: IntArray
        val childCount: Int

        fun child(index: Int): Node?
    }

    /**
     * What one check saw: whether the app shows content, and a fingerprint of
     * the app's visible nodes that [await] compares between checks to see a
     * still screen; `null` when the app has drawn nothing but empty layouts
     * yet (or no window at all), or the walk hit its bound.
     */
    data class Check(
        val content: Boolean,
        val screen: Long?,
    )

    /** True when a visible node of [packageName] under [roots] carries text or a description. */
    fun hasRenderedContent(
        roots: List<Node>,
        packageName: String,
        maxNodes: Int = MAX_NODES_PER_CHECK,
    ): Boolean = inspect(roots, packageName, maxNodes).content

    /**
     * Walk the visible nodes under [roots]: stop at the first content node of
     * [packageName] (or of the permission prompt), and fingerprint the
     * package's nodes on the way (class, bounds and child count, in walk order).
     */
    fun inspect(
        roots: List<Node>,
        packageName: String,
        maxNodes: Int = MAX_NODES_PER_CHECK,
    ): Check {
        val stack = ArrayDeque<Node>()
        for (root in roots.asReversed()) stack.addLast(root)
        var visited = 0
        var drawn = false
        var fingerprint = 17L
        while (stack.isNotEmpty()) {
            if (visited >= maxNodes) return Check(content = false, screen = null)
            val node = stack.removeLast()
            visited++
            val nodePackage = node.packageName?.toString()
            if (nodePackage in PERMISSION_PROMPT_PACKAGES) return Check(content = true, screen = null)
            if (nodePackage == packageName) {
                if (!node.text.isNullOrEmpty() || !node.contentDescription.isNullOrEmpty()) {
                    return Check(content = true, screen = null)
                }
                val className = node.className?.toString()
                val bounds = node.bounds
                fingerprint = 31 * fingerprint + (className?.hashCode() ?: 0)
                fingerprint = 31 * fingerprint + bounds.contentHashCode()
                fingerprint = 31 * fingerprint + node.childCount
                if (node.childCount == 0 &&
                    !isLayoutContainer(className) &&
                    node.viewId !in SYSTEM_BAR_BACKGROUNDS &&
                    hasArea(bounds)
                ) {
                    drawn = true
                }
            }
            for (i in node.childCount - 1 downTo 0) {
                val child = node.child(i) ?: continue
                if (child.isVisibleToUser) stack.addLast(child)
            }
        }
        return Check(content = false, screen = if (drawn) fingerprint else null)
    }

    /** A class that only lays out others: an empty one has drawn nothing of its own worth waiting on. */
    private fun isLayoutContainer(className: String?): Boolean =
        className == null || className == "android.view.ViewGroup" || className.endsWith("Layout")

    private fun hasArea(bounds: IntArray): Boolean = bounds.size == 4 && bounds[2] > bounds[0] && bounds[3] > bounds[1]

    /** Why [await] ended ready: the app showed content, or its screen held still. */
    enum class Reason(
        val wire: String,
    ) {
        CONTENT("content"),
        STILL("still"),
    }

    /** What [await] found: whether the app became ready, after how long and how many checks. */
    data class Outcome(
        val ready: Boolean,
        val elapsedMs: Long,
        val checks: Int,
        val reason: Reason? = null,
    )

    /**
     * Run [check] until it finds content, or the screen it fingerprints has
     * held still for [STILL_FOR_MS] with at least [STILL_MIN_MS] gone, or
     * [timeoutMs] has passed; it checks at least once. With [stillCounts]
     * false (a React Native app) only content ends it. A check that throws
     * (a window that went away mid-read) counts as "not yet" and as a change;
     * a [CommandCancelledException] ends the wait. Running out of time is an
     * answer, not an error: callers then go on.
     */
    fun await(
        timeoutMs: Long,
        clock: () -> Long,
        sleep: (Long) -> Unit,
        stillCounts: Boolean = true,
        check: () -> Check,
    ): Outcome {
        val start = clock()
        var checks = 0
        var lastScreen: Long? = null
        var stillSince = 0L
        while (true) {
            checks++
            val seen =
                try {
                    check()
                } catch (e: CommandCancelledException) {
                    throw e
                } catch (e: Exception) {
                    null
                }
            val now = clock()
            val elapsed = now - start
            if (seen?.content == true) return Outcome(true, elapsed, checks, Reason.CONTENT)
            val screen = seen?.screen
            if (screen == null || screen != lastScreen) stillSince = now
            lastScreen = screen
            if (stillCounts && screen != null && elapsed >= STILL_MIN_MS && now - stillSince >= STILL_FOR_MS) {
                return Outcome(true, elapsed, checks, Reason.STILL)
            }
            if (elapsed >= timeoutMs) return Outcome(false, elapsed, checks)
            sleep(minOf(POLL_INTERVAL_MS, timeoutMs - elapsed))
        }
    }
}
