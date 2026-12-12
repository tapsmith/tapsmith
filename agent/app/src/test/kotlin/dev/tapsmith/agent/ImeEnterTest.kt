package dev.tapsmith.agent

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Host-side tests for when pressKey("enter") submits the focused text field
 * through its keyboard action instead of sending a key event the keyboard can
 * drop (PILOT-527).
 */
class ImeEnterTest {
    private val enter = 66 // KeyEvent.KEYCODE_ENTER

    private fun field(
        editable: Boolean = true,
        multiLine: Boolean = false,
        advertisesImeEnter: Boolean = true,
        availableExtraData: List<String> = emptyList(),
    ) = ImeEnter.Field(editable, multiLine, advertisesImeEnter, availableExtraData)

    private fun applies(
        field: ImeEnter.Field?,
        keyCode: Int = enter,
        sdk: Int = 36,
    ) = ImeEnter.applies(keyCode, sdk, field)

    @Test
    fun `a focused single-line field that offers the keyboard action takes it`() {
        assertTrue(applies(field()))
    }

    @Test
    fun `only Enter`() {
        assertFalse(applies(field(), keyCode = 67)) // DEL
        assertFalse(applies(field(), keyCode = 4)) // BACK
        assertFalse(applies(field(), keyCode = 160)) // NUMPAD_ENTER keeps its key event
    }

    @Test
    fun `a multi-line field gets the key, which inserts a newline`() {
        assertFalse(applies(field(multiLine = true)))
    }

    @Test
    fun `nothing focused, or focus not in a text field, gets the key`() {
        assertFalse(applies(null))
        assertFalse(applies(field(editable = false)))
    }

    @Test
    fun `a field that does not offer the action gets the key`() {
        assertFalse(applies(field(advertisesImeEnter = false)))
    }

    @Test
    fun `before Android 11 the action does not exist`() {
        assertFalse(applies(field(), sdk = 29))
        assertTrue(applies(field(), sdk = 30))
    }

    @Test
    fun `a Compose field gets the key, because Compose never reports a field as multi-line`() {
        assertFalse(applies(field(availableExtraData = listOf("androidx.compose.ui.semantics.id"))))
        // A classic text view's extra data does not mark it as Compose.
        assertTrue(
            applies(
                field(
                    availableExtraData =
                        listOf(
                            "android.view.accessibility.extra.DATA_TEXT_CHARACTER_LOCATION_KEY",
                        ),
                ),
            ),
        )
    }
}
