package expo.modules.chenativecontrols

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.ContextWrapper
import android.view.KeyEvent
import android.view.Window
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.IdentityHashMap
import java.util.WeakHashMap

class CheKeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CheKeyboardCommands")

    View(CheKeyboardCommandsView::class) {
      Prop("enabledCommands") { view: CheKeyboardCommandsView, commands: List<String> ->
        view.updateEnabledCommands(commands.toSet())
      }
      Events("onCommand")
    }
  }
}

class CheKeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  var enabledCommands = emptySet<String>()
  private val jumpModifier = JumpModifierTracker { held ->
    if (held && !enabledCommands.contains("thread.jump.1")) return@JumpModifierTracker false
    onCommand(mapOf("command" to if (held) "threadJumpHold" else "threadJumpRelease"))
    true
  }

  private var capturedWindow: Window? = null

  fun updateEnabledCommands(next: Set<String>) {
    if (!next.contains("thread.jump.1")) jumpModifier.release()
    enabledCommands = next
  }

  // Keys reach views only along the focus path, and often nothing is focused, so capture them
  // where the host window (activity or modal dialog) receives them.
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    installKeyCapture()
  }

  override fun onDetachedFromWindow() {
    jumpModifier.release()
    capturedWindow?.let { KeyCaptureRegistry.unregister(it, this) }
    capturedWindow = null
    super.onDetachedFromWindow()
  }

  // The host window can be unknown at attach or replaced when a dialog mounts, so refresh on focus.
  private fun installKeyCapture() {
    val window = resolveHostWindow() ?: return
    if (capturedWindow !== window) {
      capturedWindow?.let { KeyCaptureRegistry.unregister(it, this) }
      capturedWindow = window
    }
    KeyCaptureRegistry.register(window, this)
  }

  private fun resolveHostWindow(): Window? =
    windowFromContext(rootView?.context)
      ?: windowFromContext(context)
      ?: appContext.currentActivity?.window

  internal fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val command = commandFor(event)?.takeIf { enabledCommands.contains(it) } ?: return false
    onCommand(mapOf("command" to command))
    return true
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) installKeyCapture()
    // A release while another window has focus never arrives.
    if (!hasWindowFocus) jumpModifier.release()
  }

  private fun commandFor(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) return null
    return when {
      !event.isCtrlPressed || event.isAltPressed -> null
      event.keyCode == KeyEvent.KEYCODE_C && event.isShiftPressed -> "copyThreadReference"
      event.keyCode == KeyEvent.KEYCODE_H && event.isShiftPressed -> "cycleHost"
      event.isShiftPressed || event.isMetaPressed -> null
      event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 ->
        "thread.jump.${event.keyCode - KeyEvent.KEYCODE_1 + 1}"
      else -> null
    }
  }
}

private fun windowFromContext(start: Context?): Window? {
  var current = start
  while (current is ContextWrapper && current !is Activity) {
    current = current.baseContext.takeUnless { it === current }
  }
  return when (current) {
    is Activity -> current.window
    is Dialog -> current.window
    else -> null
  }
}

/**
 * Installs at most one [KeyCaptureDispatcher] per [Window], preventing unbounded callback wrapper
 * chains when multiple [CheKeyboardCommandsView] instances attach or trade focus.
 */
private object KeyCaptureRegistry {
  private val dispatchers = WeakHashMap<Window, KeyCaptureDispatcher>()

  fun register(window: Window, view: CheKeyboardCommandsView) {
    val currentCallback = window.callback ?: return
    val existing = dispatchers[window]
    if (existing != null && containsCallback(currentCallback, existing)) {
      existing.add(view)
      return
    }
    val base = (currentCallback as? KeyCaptureDispatcher)?.base ?: currentCallback
    val dispatcher = KeyCaptureDispatcher(base)
    existing?.copyViewsTo(dispatcher)
    dispatcher.add(view)
    dispatchers[window] = dispatcher
    if (window.callback !== dispatcher) {
      window.callback = dispatcher
    }
  }

  private fun containsCallback(root: Window.Callback, target: KeyCaptureDispatcher): Boolean {
    var current: Window.Callback? = root
    val visited = Collections.newSetFromMap(IdentityHashMap<Window.Callback, Boolean>())
    var depth = 0
    while (current != null && depth < 16 && visited.add(current)) {
      if (current === target) return true
      current = unwrapCallback(current)
      depth++
    }
    return false
  }

  private fun unwrapCallback(callback: Window.Callback): Window.Callback? {
    if (callback is KeyCaptureDispatcher) return callback.base
    var wrapped = runCatching {
      callback.javaClass.getMethod("getWrapped").invoke(callback) as? Window.Callback
    }.getOrNull()?.takeUnless { it === callback }
    var clazz: Class<*>? = callback.javaClass
    while (wrapped == null && clazz != null && clazz != Any::class.java) {
      wrapped = clazz.declaredFields.firstNotNullOfOrNull { field ->
        if (!Window.Callback::class.java.isAssignableFrom(field.type)) {
          return@firstNotNullOfOrNull null
        }
        runCatching {
          field.isAccessible = true
          field.get(callback) as? Window.Callback
        }.getOrNull()?.takeUnless { it === callback }
      }
      clazz = clazz.superclass
    }
    return wrapped
  }

  fun unregister(window: Window, view: CheKeyboardCommandsView) {
    val dispatcher = dispatchers[window] ?: return
    dispatcher.remove(view)
    if (dispatcher.isEmpty()) {
      dispatchers.remove(window)
      if (window.callback === dispatcher) {
        window.callback = dispatcher.base
      }
    }
  }
}

private class KeyCaptureDispatcher(val base: Window.Callback) : Window.Callback by base {
  private val views = ArrayList<WeakReference<CheKeyboardCommandsView>>()

  fun add(view: CheKeyboardCommandsView) {
    prune()
    if (views.none { it.get() === view }) {
      views.add(WeakReference(view))
    }
  }

  fun copyViewsTo(target: KeyCaptureDispatcher) {
    prune()
    for (ref in views) {
      ref.get()?.let { target.add(it) }
    }
  }

  fun remove(view: CheKeyboardCommandsView) {
    views.removeAll { it.get() == null || it.get() === view }
  }

  fun isEmpty(): Boolean {
    prune()
    return views.isEmpty()
  }

  private fun prune() {
    views.removeAll { it.get() == null }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    prune()
    // Deliver to the most recently registered view first (e.g. a modal overlay above the root).
    for (index in views.lastIndex downTo 0) {
      val view = views[index].get() ?: continue
      if (view.handleKeyEvent(event)) return true
    }
    return base.dispatchKeyEvent(event)
  }
}

/**
 * Tracks Ctrl held on its own, for the thread jump hints. [report] returns whether it reported a
 * hold, so a release is only reported after one.
 */
class JumpModifierTracker(private val report: (held: Boolean) -> Boolean) {
  private var reported = false

  fun onKeyEvent(event: KeyEvent) {
    val down = event.action == KeyEvent.ACTION_DOWN
    val ctrlKey = isCtrlKey(event.keyCode)
    val ctrlAlone = isCtrlAlone(event, ctrlKey)
    when {
      down && ctrlKey && ctrlAlone -> {
        if (!reported) reported = report(true)
      }
      // A digit keeps the hints for the next jump; any other key makes this another shortcut.
      down && ctrlAlone && event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
      down || ctrlKey -> release()
    }
  }

  private fun isCtrlKey(keyCode: Int) =
    keyCode == KeyEvent.KEYCODE_CTRL_LEFT || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT

  // The Ctrl key's own press may not carry the Ctrl meta state yet.
  private fun isCtrlAlone(event: KeyEvent, ctrlKey: Boolean) =
    (event.isCtrlPressed || ctrlKey) &&
      !event.isShiftPressed &&
      !event.isAltPressed &&
      !event.isMetaPressed

  fun release() {
    if (!reported) return
    reported = false
    report(false)
  }
}
