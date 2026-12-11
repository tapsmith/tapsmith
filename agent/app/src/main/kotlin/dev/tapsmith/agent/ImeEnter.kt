package dev.tapsmith.agent

/**
 * When `pressKey("enter")` submits the focused text field through its
 * keyboard action (`ACTION_IME_ENTER`) instead of sending an Enter key event
 * (PILOT-527).
 *
 * A key event goes to the keyboard app before the field sees it, and the
 * keyboard can drop it. Right after type() it does: setting a field's text
 * makes the keyboard restart its input session, and Gboard drops key events
 * while it does so ("Skip consuming an event as keyboard status is
 * INACTIVE"). The key press still reports success, and the field never
 * submits. Nothing outside the keyboard's process shows when it is ready
 * again, so there is nothing to wait for.
 *
 * `ACTION_IME_ENTER` needs no keyboard: the field runs its editor action
 * (`TextView.onEditorAction`) in the app, as the keyboard's Enter key does,
 * and when the app's listener leaves it alone, the field sends itself an
 * Enter key down and up that skip the keyboard, so key listeners still see
 * Enter. It applies only where Enter means "submit":
 *
 * - The key is Enter (KEYCODE_ENTER). Other keys, and the numeric keypad's
 *   Enter, keep their key event.
 * - Android 11 (API 30) or later, where the action exists.
 * - The focused element is an editable text field that offers the action.
 * - The field is single-line: in a multi-line field Enter inserts a newline,
 *   which the action would not do.
 * - The field is not Jetpack Compose. Compose offers the action on every
 *   text field but never reports one as multi-line, so a multi-line Compose
 *   field cannot be told apart. Compose marks its nodes with
 *   [COMPOSE_EXTRA_DATA] in their available extra data.
 */
internal object ImeEnter {
    private const val KEYCODE_ENTER = 66

    /** The first API level with `AccessibilityAction.ACTION_IME_ENTER`. */
    const val MIN_SDK = 30

    /** The extra-data key Compose lists on every node it publishes. */
    const val COMPOSE_EXTRA_DATA = "androidx.compose.ui.semantics.id"

    /** What [applies] reads from the input-focused node. */
    data class Field(
        val editable: Boolean,
        val multiLine: Boolean,
        val advertisesImeEnter: Boolean,
        val availableExtraData: List<String>,
    )

    /** Whether Enter ([keyCode]) on [field] (null: nothing has input focus) takes the field's keyboard action. */
    fun applies(
        keyCode: Int,
        sdkInt: Int,
        field: Field?,
    ): Boolean =
        keyCode == KEYCODE_ENTER &&
            sdkInt >= MIN_SDK &&
            field != null &&
            field.editable &&
            !field.multiLine &&
            field.advertisesImeEnter &&
            COMPOSE_EXTRA_DATA !in field.availableExtraData
}
