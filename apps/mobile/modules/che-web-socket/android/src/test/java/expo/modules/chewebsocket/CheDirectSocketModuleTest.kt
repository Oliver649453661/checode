package expo.modules.chewebsocket

import com.facebook.react.bridge.BridgeReactContext
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [31])
class CheDirectSocketModuleTest {
  @Test fun registersTheNetworkAndCancellableHandshakeAtLaunch() {
    val react = BridgeReactContext(RuntimeEnvironment.getApplication())
    val context = AppContext(
      object : ModulesProvider {
        override fun getModulesMap() = emptyMap<Class<out Module>, String?>()
      },
      expo.modules.core.ModuleRegistry(emptyList(), emptyList()),
      WeakReference(react)
    )
    try {
      val module = CheDirectSocketModule()
      context.registry.register(module, null)
      val exported = requireNotNull(context.registry.getModuleHolder(module)).definition
      assertTrue(
        exported.syncFunctions.keys.containsAll(listOf("network", "connectWithHeaders", "close"))
      )
    } finally {
      context.javaClass.declaredMethods.first {
        it.name.startsWith("onDestroy") && it.parameterCount == 0
      }.invoke(context)
      react.destroy()
    }
  }
}
