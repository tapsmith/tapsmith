package dev.tapsmith.agent

/*
 * A walk that brings the accessibility cache up to date with the app below
 * API 34, where `UiAutomation.clearCache()` does not exist (PILOT-1588).
 *
 * The cache is kept current by the app's accessibility events, and Jetpack
 * Compose sends none while a lazy list scrolls: after a scroll step's drag
 * the cache still held the list's rows from before it, so the step's find
 * (whose walk reads the cache) missed a row that was on screen, and the next
 * drag carried it off. Refreshing a node re-fetches it from the app and puts
 * the current one in the cache, children included, so refreshing each node
 * before its children are read reaches every row now shown.
 *
 * Nothing here touches Android, so the JVM tests drive it with fakes.
 */
internal object TreeRefresh {
    /** At most this many nodes per walk: each is one round-trip to the app. */
    const val MAX_NODES = 1_500

    /**
     * Refresh [roots] and, depth first, every node under them that is shown
     * to the user. [refresh] re-fetches a node and returns false when it went
     * away (its subtree is skipped); [children] reads a node's children after
     * its refresh. Returns how many nodes were refreshed.
     */
    fun <T> walk(
        roots: List<T>,
        refresh: (T) -> Boolean,
        children: (T) -> List<T>,
        isVisible: (T) -> Boolean,
        maxNodes: Int = MAX_NODES,
    ): Int {
        val stack = ArrayDeque<T>()
        roots.asReversed().forEach(stack::addLast)
        var count = 0
        while (stack.isNotEmpty() && count < maxNodes) {
            val node = stack.removeLast()
            count++
            // A node the user cannot see is refreshed (its own visibility is
            // read fresh) but not descended into: the find's walk skips it too.
            if (!refresh(node) || !isVisible(node)) continue
            children(node).asReversed().forEach(stack::addLast)
        }
        return count
    }
}
