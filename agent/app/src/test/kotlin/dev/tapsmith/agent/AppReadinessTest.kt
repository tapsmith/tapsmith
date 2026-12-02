package dev.tapsmith.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The `waitForAppReady` check (PILOT-976): the same verdict the dump-based check gave. */
class AppReadinessTest {
    private val pkg = "com.example.app"
    private val content = AppReadiness.Check(content = true, screen = null)
    private val noContent = AppReadiness.Check(content = false, screen = null)

    private class FakeNode(
        override val packageName: CharSequence? = "com.example.app",
        override val text: CharSequence? = null,
        override val contentDescription: CharSequence? = null,
        override val isVisibleToUser: Boolean = true,
        override val className: CharSequence? = "android.widget.FrameLayout",
        override val viewId: String? = null,
        override val bounds: IntArray = intArrayOf(0, 0, 1080, 2400),
        val children: List<FakeNode> = emptyList(),
    ) : AppReadiness.Node {
        var reads = 0

        override val childCount: Int get() = children.size

        override fun child(index: Int): AppReadiness.Node? {
            reads++
            return children[index]
        }
    }

    @Test
    fun `a bare window of the package is not content`() {
        val splash = FakeNode(children = listOf(FakeNode(children = listOf(FakeNode()))))
        assertFalse(AppReadiness.hasRenderedContent(listOf(splash), pkg))
    }

    @Test
    fun `a text node of the package is content`() {
        val root = FakeNode(children = listOf(FakeNode(), FakeNode(text = "Welcome")))
        assertTrue(AppReadiness.hasRenderedContent(listOf(root), pkg))
    }

    @Test
    fun `a description-only node counts, which includes the hooks marker`() {
        val root = FakeNode(children = listOf(FakeNode(contentDescription = "tapsmith-hooks:1;epoch=0")))
        assertTrue(AppReadiness.hasRenderedContent(listOf(root), pkg))
    }

    @Test
    fun `text in another package's window does not count`() {
        val launcher =
            FakeNode(
                packageName = "com.android.launcher3",
                children = listOf(FakeNode(packageName = "com.android.launcher3", text = "Phone")),
            )
        val splash = FakeNode()
        assertFalse(AppReadiness.hasRenderedContent(listOf(launcher, splash), pkg))
    }

    @Test
    fun `a system permission prompt over the app counts as the app being up`() {
        // The touch-modal prompt hides the app's own windows from accessibility.
        for (prompter in listOf("com.android.permissioncontroller", "com.google.android.permissioncontroller")) {
            val prompt =
                FakeNode(
                    packageName = prompter,
                    children = listOf(FakeNode(packageName = prompter, text = "Allow Example to send you notifications?")),
                )
            assertTrue(prompter, AppReadiness.hasRenderedContent(listOf(prompt), pkg))
        }
    }

    @Test
    fun `an invisible subtree is skipped, as the hierarchy dump skips it`() {
        val hidden = FakeNode(isVisibleToUser = false, text = "Offscreen", children = listOf(FakeNode(text = "Below")))
        assertFalse(AppReadiness.hasRenderedContent(listOf(FakeNode(children = listOf(hidden))), pkg))
    }

    @Test
    fun `a window root is read whatever its visibility, as the dump writes it`() {
        val root = FakeNode(isVisibleToUser = false, text = "Root text")
        assertTrue(AppReadiness.hasRenderedContent(listOf(root), pkg))
    }

    @Test
    fun `empty text and description are not content`() {
        val root = FakeNode(children = listOf(FakeNode(text = "", contentDescription = "")))
        assertFalse(AppReadiness.hasRenderedContent(listOf(root), pkg))
    }

    @Test
    fun `the walk stops at the first match`() {
        val later = FakeNode(children = listOf(FakeNode(text = "x"), FakeNode(text = "y")))
        val root = FakeNode(children = listOf(FakeNode(text = "first"), later))
        assertTrue(AppReadiness.hasRenderedContent(listOf(root), pkg))
        assertEquals(0, later.reads)
    }

    @Test
    fun `the walk is bounded`() {
        val wide = FakeNode(children = List(50) { FakeNode() } + FakeNode(text = "late"))
        assertFalse(AppReadiness.hasRenderedContent(listOf(wide), pkg, maxNodes = 10))
        assertTrue(AppReadiness.hasRenderedContent(listOf(wide), pkg, maxNodes = 100))
    }

    @Test
    fun `await returns on the first ready check`() {
        var now = 0L
        var checks = 0
        val outcome =
            AppReadiness.await(timeoutMs = 10_000, clock = { now }, sleep = { now += it }) {
                checks++
                AppReadiness.Check(content = checks == 3, screen = null)
            }
        assertTrue(outcome.ready)
        assertEquals(AppReadiness.Reason.CONTENT, outcome.reason)
        assertEquals(3, outcome.checks)
        assertEquals(2 * AppReadiness.POLL_INTERVAL_MS, outcome.elapsedMs)
    }

    @Test
    fun `await gives up at its budget without overshooting it`() {
        var now = 0L
        val outcome = AppReadiness.await(timeoutMs = 120, clock = { now }, sleep = { now += it }) { noContent }
        assertFalse(outcome.ready)
        assertEquals(120L, outcome.elapsedMs)
    }

    @Test
    fun `a check that throws counts as not ready and keeps polling`() {
        var now = 0L
        var checks = 0
        val outcome =
            AppReadiness.await(timeoutMs = 1_000, clock = { now }, sleep = { now += it }) {
                checks++
                if (checks == 1) throw IllegalStateException("window gone")
                content
            }
        assertTrue(outcome.ready)
        assertEquals(2, outcome.checks)
    }

    @Test(expected = CommandCancelledException::class)
    fun `a cancelled command stops the wait`() {
        var now = 0L
        AppReadiness.await(timeoutMs = 1_000, clock = { now }, sleep = { now += it }) {
            throw CommandCancelledException("Command abandoned: connection closed")
        }
    }

    @Test
    fun `a zero budget still checks once`() {
        var now = 0L
        val outcome = AppReadiness.await(timeoutMs = 0, clock = { now }, sleep = { now += it }) { content }
        assertTrue(outcome.ready)
    }

    // ── A still screen without content (PILOT-1564) ──

    @Test
    fun `the fingerprint is the same for the same screen and changes with it`() {
        fun screen(logoTop: Int) =
            listOf(
                FakeNode(
                    children =
                        listOf(
                            FakeNode(className = "android.widget.ImageView", bounds = intArrayOf(0, logoTop, 100, logoTop + 100)),
                        ),
                ),
            )
        val first = AppReadiness.inspect(screen(10), pkg)
        assertFalse(first.content)
        assertNotNull(first.screen)
        assertEquals(first.screen, AppReadiness.inspect(screen(10), pkg).screen)
        assertNotEquals(first.screen, AppReadiness.inspect(screen(20), pkg).screen)
    }

    @Test
    fun `only the app's own nodes make up the screen`() {
        // The status bar's clock ticks; the app's screen has not changed.
        fun withClock(time: String) =
            listOf(
                FakeNode(
                    packageName = "com.android.systemui",
                    children = listOf(FakeNode(packageName = "com.android.systemui", className = time)),
                ),
                FakeNode(children = listOf(FakeNode(className = "android.widget.ImageView"))),
            )
        assertEquals(AppReadiness.inspect(withClock("12:00"), pkg).screen, AppReadiness.inspect(withClock("12:01"), pkg).screen)
    }

    @Test
    fun `a booting React Native app's empty layouts are not a screen yet`() {
        // What a React Native app shows while its bundle loads: a chain of
        // layouts ending in an empty ViewGroup. It is as still as a finished
        // screen, and must not end the wait.
        val booting =
            FakeNode(
                children =
                    listOf(
                        FakeNode(
                            className = "android.widget.LinearLayout",
                            children = listOf(FakeNode(children = listOf(FakeNode(className = "android.view.ViewGroup")))),
                        ),
                    ),
            )
        assertNull(AppReadiness.inspect(listOf(booting), pkg).screen)
    }

    @Test
    fun `the decor's system-bar backgrounds are not drawn content`() {
        // A blank Activity's window: its content is empty, and the decor's
        // bar backgrounds are plain Views.
        val decor =
            FakeNode(
                children =
                    listOf(
                        FakeNode(className = "android.widget.LinearLayout", children = listOf(FakeNode())),
                        FakeNode(className = "android.view.View", viewId = "android:id/statusBarBackground"),
                        FakeNode(className = "android.view.View", viewId = "android:id/navigationBarBackground"),
                    ),
            )
        assertNull(AppReadiness.inspect(listOf(decor), pkg).screen)
    }

    @Test
    fun `a custom view or a surface counts as drawn, an empty one does not`() {
        for (drawnClass in listOf("android.view.View", "android.view.SurfaceView", "android.widget.ImageView")) {
            assertNotNull(
                drawnClass,
                AppReadiness.inspect(listOf(FakeNode(children = listOf(FakeNode(className = drawnClass)))), pkg).screen,
            )
        }
        val zeroSize = FakeNode(children = listOf(FakeNode(className = "android.widget.ImageView", bounds = intArrayOf(0, 0, 0, 0))))
        assertNull(AppReadiness.inspect(listOf(zeroSize), pkg).screen)
    }

    @Test
    fun `no visible node of the app is no screen yet`() {
        // The launcher is still in front: nothing of the app to call still.
        val launcher = FakeNode(packageName = "com.android.launcher3", children = listOf(FakeNode(packageName = "com.android.launcher3")))
        assertNull(AppReadiness.inspect(listOf(launcher), pkg).screen)
    }

    @Test
    fun `a walk that hits its bound has no screen`() {
        val wide = FakeNode(children = List(50) { FakeNode() })
        assertNull(AppReadiness.inspect(listOf(wide), pkg, maxNodes = 10).screen)
    }

    @Test
    fun `a still screen ends the wait once the minimum has passed`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 10_000, clock = { now }, sleep = { now += it }) {
                AppReadiness.Check(content = false, screen = 42L)
            }
        assertTrue(outcome.ready)
        assertEquals(AppReadiness.Reason.STILL, outcome.reason)
        assertEquals(AppReadiness.STILL_MIN_MS, outcome.elapsedMs)
    }

    @Test
    fun `a screen that changes late must then hold still for the whole window`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 10_000, clock = { now }, sleep = { now += it }) {
                AppReadiness.Check(content = false, screen = if (now < 2_000) now else 7L)
            }
        assertTrue(outcome.ready)
        assertEquals(AppReadiness.Reason.STILL, outcome.reason)
        assertEquals(2_000 + AppReadiness.STILL_FOR_MS, outcome.elapsedMs)
    }

    @Test
    fun `a screen that keeps changing waits for content or the budget`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 3_000, clock = { now }, sleep = { now += it }) {
                AppReadiness.Check(content = false, screen = now)
            }
        assertFalse(outcome.ready)
        assertNull(outcome.reason)
        assertEquals(3_000L, outcome.elapsedMs)
    }

    @Test
    fun `content still ends the wait at once, before the minimum`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 10_000, clock = { now }, sleep = { now += it }) {
                AppReadiness.Check(content = now >= 300, screen = 42L)
            }
        assertEquals(AppReadiness.Reason.CONTENT, outcome.reason)
        assertEquals(300L, outcome.elapsedMs)
    }

    @Test
    fun `no app window is never still`() {
        var now = 0L
        val outcome = AppReadiness.await(timeoutMs = 2_000, clock = { now }, sleep = { now += it }) { noContent }
        assertFalse(outcome.ready)
    }

    @Test
    fun `a check that throws breaks the stillness`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 10_000, clock = { now }, sleep = { now += it }) {
                if (now == 800L) throw IllegalStateException("window gone")
                AppReadiness.Check(content = false, screen = 42L)
            }
        assertEquals(AppReadiness.Reason.STILL, outcome.reason)
        assertEquals(850 + AppReadiness.STILL_FOR_MS, outcome.elapsedMs)
    }

    @Test
    fun `a React Native app is never ready on a still screen, only on content`() {
        // Its native splash image is drawn and still while the bundle loads.
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 3_000, clock = { now }, sleep = { now += it }, stillCounts = false) {
                AppReadiness.Check(content = now >= 2_500, screen = 42L)
            }
        assertEquals(AppReadiness.Reason.CONTENT, outcome.reason)
        assertEquals(2_500L, outcome.elapsedMs)
    }

    @Test
    fun `a budget below the minimum never ends on a still screen`() {
        var now = 0L
        val outcome =
            AppReadiness.await(timeoutMs = 600, clock = { now }, sleep = { now += it }) {
                AppReadiness.Check(content = false, screen = 42L)
            }
        assertFalse(outcome.ready)
    }
}
