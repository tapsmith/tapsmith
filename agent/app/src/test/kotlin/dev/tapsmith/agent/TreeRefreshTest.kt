package dev.tapsmith.agent

import org.junit.Assert.assertEquals
import org.junit.Test

/** The refreshing walk that freshens the accessibility cache below API 34 (PILOT-1588). */
class TreeRefreshTest {
    /**
     * A node as the cache holds it ([cached] children) and as the app has it
     * now ([live] children, [visible]); refreshing it swaps the one for the other.
     */
    private class Node(
        val name: String,
        var cached: List<Node> = emptyList(),
        val live: List<Node> = cached,
        val visible: Boolean = true,
        val gone: Boolean = false,
    ) {
        var refreshed = false
    }

    private fun walk(
        roots: List<Node>,
        maxNodes: Int = TreeRefresh.MAX_NODES,
    ): Int =
        TreeRefresh.walk(
            roots,
            refresh = { n ->
                n.refreshed = true
                if (!n.gone) n.cached = n.live
                !n.gone
            },
            children = { it.cached },
            isVisible = { it.visible },
            maxNodes = maxNodes,
        )

    @Test
    fun `a node is refreshed before its children are read, so rows the cache never saw are reached`() {
        // The list's cached children are the rows before the drag; the app's
        // are the rows after it.
        val newRow = Node("row 30")
        val list = Node("list", cached = listOf(Node("row 20")), live = listOf(newRow))
        val n = walk(listOf(Node("root", cached = listOf(list))))
        assertEquals(true, newRow.refreshed)
        assertEquals(3, n)
    }

    @Test
    fun `nodes not shown to the user are refreshed but not descended into`() {
        val child = Node("child")
        val hidden = Node("hidden", cached = listOf(child), visible = false)
        walk(listOf(Node("root", cached = listOf(hidden))))
        assertEquals(true, hidden.refreshed)
        assertEquals(false, child.refreshed)
    }

    @Test
    fun `a node that went away is skipped with its subtree`() {
        val child = Node("child")
        val gone = Node("gone", cached = listOf(child), gone = true)
        val after = Node("after")
        walk(listOf(Node("root", cached = listOf(gone, after))))
        assertEquals(false, child.refreshed)
        assertEquals(true, after.refreshed)
    }

    @Test
    fun `the walk stops at its node cap`() {
        val rows = (1..50).map { Node("row $it") }
        val n = walk(listOf(Node("root", cached = rows)), maxNodes = 10)
        assertEquals(10, n)
        assertEquals(9, rows.count { it.refreshed })
    }
}
