package expo.modules.chewidgetexpiry

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CheWidgetExpiryModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CheWidgetExpiry")
    Function("schedule") { name: String, deadlines: List<Double> ->
      val context = appContext.reactContext ?: return@Function
      WidgetExpiryReceiver.schedule(context, name, deadlines.map { it.toLong() }.toLongArray())
    }
    Function("hasInstalledWidget") { name: String ->
      val context = appContext.reactContext ?: return@Function false
      WidgetExpiryReceiver.hasInstalledWidget(context, name)
    }
  }
}
