package expo.modules.checomposereditor

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.LruCache
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

internal object CheChipIcons {
  private const val MAX_CACHE_BYTES = 4 * 1024 * 1024
  private const val NETWORK_TIMEOUT_MS = 5_000

  private val images = object : LruCache<String, Bitmap>(MAX_CACHE_BYTES) {
    override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount.coerceAtLeast(1)
  }
  private val pending = HashMap<String, MutableList<WeakReference<(String) -> Unit>>>()
  private val downloads = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())

  fun cached(uri: String): Bitmap? = images.get(uri)

  fun load(context: Context, uri: String, onLoaded: (String) -> Unit): Bitmap? =
    images.get(uri) ?: when {
      uri.isEmpty() -> null
      uri.startsWith("http://") || uri.startsWith("https://") -> {
        download(uri, onLoaded)
        null
      }
      else -> decodeLocal(context, uri)?.also { images.put(uri, it) }
    }

  private fun download(uri: String, onLoaded: (String) -> Unit) {
    val waiting = pending[uri]
    if (waiting != null) {
      if (waiting.none { it.get() === onLoaded }) {
        waiting.add(WeakReference(onLoaded))
      }
      return
    }
    pending[uri] = mutableListOf(WeakReference(onLoaded))
    downloads.execute {
      val bitmap = runCatching {
        val connection = URL(uri).openConnection() as HttpURLConnection
        connection.connectTimeout = NETWORK_TIMEOUT_MS
        connection.readTimeout = NETWORK_TIMEOUT_MS
        connection.instanceFollowRedirects = true
        try {
          connection.inputStream.use(BitmapFactory::decodeStream)
        } finally {
          connection.disconnect()
        }
      }.getOrNull()
      main.post {
        val callbacks = pending.remove(uri).orEmpty()
        if (bitmap != null) {
          images.put(uri, bitmap)
          callbacks.forEach { it.get()?.invoke(uri) }
        }
      }
    }
  }

  private fun decodeLocal(context: Context, uri: String): Bitmap? = runCatching {
    when {
      uri.startsWith("/") -> BitmapFactory.decodeFile(uri)
      uri.startsWith("file:") -> Uri.parse(uri).path?.let(BitmapFactory::decodeFile)
      else -> context.resources.getIdentifier(uri, "drawable", context.packageName)
        .takeIf { it != 0 }
        ?.let { BitmapFactory.decodeResource(context.resources, it) }
    }
  }.getOrNull()
}
