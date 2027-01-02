package expo.modules.chewebsocket

import android.net.ConnectivityManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.TimeUnit
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** Only direct proof-bound handshakes use this client. Other sockets stay on React Native. */
class CheDirectSocketModule : Module() {
  private val sockets = mutableMapOf<Int, WebSocket>()
  private var nextId = 0
  private val network
    get() = appContext.reactContext
      ?.getSystemService(ConnectivityManager::class.java)
      ?.activeNetwork
  private val client by lazy {
    OkHttpClient.Builder()
      .followRedirects(false)
      .retryOnConnectionFailure(false)
      .minWebSocketMessageToCompress(Long.MAX_VALUE)
      .callTimeout(20, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.SECONDS)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("CheDirectSocket")
    Events("open", "message", "error", "close")
    Function("network") { runCatching { network?.networkHandle?.toString() }.getOrNull() }
    Function("connectWithHeaders") { url: String, headers: Map<String, String> ->
      runCatching { dial(url, headers) }.getOrDefault(-1)
    }
    Function("sendText") { id: Int, text: String -> socket(id)?.send(text) }
    Function("sendBinary") { id: Int, bytes: ByteArray -> socket(id)?.send(bytes.toByteString()) }
    Function("close") { id: Int, code: Int, reason: String ->
      val socket = socket(id) ?: return@Function
      if (code == 0) socket.cancel() else socket.close(code, reason)
    }
    OnDestroy {
      synchronized(sockets) {
        sockets.values.forEach { it.cancel() }
        sockets.clear()
      }
    }
  }

  private fun socket(id: Int) = synchronized(sockets) { sockets[id] }

  private fun dial(url: String, headers: Map<String, String>): Int {
    // Pin DNS and the TCP connection to the very network that answered the public descriptor.
    val checked = network?.takeIf { it.networkHandle.toString() == headers["x-che-network"] }
      ?: return -1
    val request = Request.Builder().url(url)
      .header("Authorization", headers.getValue("authorization"))
      .header("DPoP", headers.getValue("dpop"))
      .build()
    val bound = client.newBuilder().socketFactory(checked.socketFactory)
      .dns(object : Dns {
        override fun lookup(hostname: String) = checked.getAllByName(hostname).toList()
      }).build()
    return synchronized(sockets) {
      val id = ++nextId
      sockets[id] = bound.newWebSocket(request, Listener(id))
      id
    }
  }

  private inner class Listener(private val id: Int) : WebSocketListener() {
    override fun onOpen(webSocket: WebSocket, response: Response) = emit("open")

    override fun onMessage(webSocket: WebSocket, text: String) = emit("message", "text" to text)

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) =
      emit("message", "data" to bytes.toByteArray())

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      webSocket.close(1000, null)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
      finish(code, reason, true)

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      emit("error", "message" to "WebSocket connection failed")
      finish(1006, "", false)
    }

    private fun emit(event: String, vararg fields: Pair<String, Any>) = synchronized(sockets) {
      if (id in sockets) sendEvent(event, mapOf("id" to id, *fields))
    }

    private fun finish(code: Int, reason: String, clean: Boolean) = synchronized(sockets) {
      if (sockets.remove(id) != null) {
        val info = mapOf("id" to id, "code" to code, "reason" to reason, "wasClean" to clean)
        sendEvent("close", info)
      }
    }
  }
}
