package expo.modules.chenativecontrols

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.text.format.DateFormat
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

class CheNativeControlsModule : Module() {
  private var filePreviewPromise: Promise? = null

  override fun definition() = ModuleDefinition {
    Name("CheNativeControls")

    // React Native sets this once, at launch, from the system theme rather than the app's.
    AsyncFunction("setNavigationBarStyle") { light: Boolean ->
      // Below Android 10, React Native paints the navigation bar color itself.
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return@AsyncFunction
      val window = appContext.currentActivity?.window ?: return@AsyncFunction
      val controller = WindowCompat.getInsetsController(window, window.decorView)
      controller.isAppearanceLightNavigationBars = light
    }.runOnQueue(Queues.MAIN)

    Function("is24HourFormat") {
      val context = appContext.reactContext ?: error("The app is not active.")
      DateFormat.is24HourFormat(context)
    }

    AsyncFunction("generateDpopKey") { CheDpopKeys.generate() }

    AsyncFunction("dpopKeyMatches") { privateKey: ByteArray, publicKey: ByteArray ->
      CheDpopKeys.matches(privateKey, publicKey)
    }

    AsyncFunction("signDpop") { key: ByteArray, input: ByteArray -> CheDpopKeys.sign(key, input) }

    AsyncFunction("compressText", ::compressText)

    AsyncFunction("decompressText", ::decompressText)

    AsyncFunction("openFile", ::openFile).runOnQueue(Queues.MAIN)

    AsyncFunction("consumeLaunchIntent") { _: String ->
      consumeLaunchIntent()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("saveToMediaLibrary") { uri: String, mimeType: String, name: String ->
      val context = appContext.reactContext ?: error("The app is not active.")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        saveMediaToLibrary(context, Uri.parse(uri), mimeType, name)
      } else {
        error("Saving media needs Android 10 or later.")
      }
    }

    OnActivityResult { _, (requestCode) ->
      if (requestCode == 7343) finishFilePreview()
    }

    OnActivityEntersForeground {
      // Unstick if an external viewer launched in another task without returning onActivityResult.
      finishFilePreview()
    }

    Function("getShowcasePairingUrl") {
      appContext.currentActivity?.intent?.getStringExtra("showcasePairingUrl")
    }

    Function("getShowcaseScene") {
      val storedScene = appContext.reactContext
        ?.filesDir
        ?.resolve("che-showcase-scene")
        ?.takeIf { it.isFile }
        ?.readText()
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
      storedScene ?: appContext.currentActivity?.intent?.getStringExtra("showcaseScene")
    }

    // The palette is fixed for the whole capture, so it only ever arrives as a
    // launch extra — unlike the scene, which the runner rewrites in place.
    Function("getShowcaseTheme") {
      appContext.currentActivity?.intent?.getStringExtra("showcaseTheme")
    }

    Function("prepareShowcaseCapture") {
      // Android app data is cleared by the host runner before launch.
    }

    Function("markShowcaseReady") { scene: String ->
      appContext.reactContext
        ?.filesDir
        ?.resolve("che-showcase-ready")
        ?.writeText(scene)
    }
  }

  @Suppress("TooGenericExceptionCaught") // Clear the pending promise before rethrowing.
  private fun openFile(uri: String, mimeType: String, promise: Promise) {
    check(filePreviewPromise == null) { "A document viewer is already open." }
    val activity = appContext.currentActivity ?: error("The app is not active.")
    val file = File(URI(uri)).canonicalFile
    require(file.isFile) { "The file is no longer available." }
    val contentUri = FileProvider.getUriForFile(
      activity,
      "${activity.packageName}.FileSystemFileProvider",
      file
    )
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(contentUri, mimeType)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    filePreviewPromise = promise
    try {
      activity.startActivityForResult(intent, 7343)
    } catch (error: Exception) {
      filePreviewPromise = null
      throw error
    }
  }

  private fun finishFilePreview() {
    filePreviewPromise?.resolve(null)
    filePreviewPromise = null
  }

  private fun consumeLaunchIntent(): Boolean {
    val activity = appContext.currentActivity ?: return false
    val intent = activity.intent
    return when {
      intent == null || intent.getBooleanExtra(LAUNCH_INTENT_CONSUMED_EXTRA, false) -> false
      intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE -> true
      else -> {
        val replacement = Intent(Intent.ACTION_MAIN)
          .addCategory(Intent.CATEGORY_LAUNCHER)
          .putExtra(LAUNCH_INTENT_CONSUMED_EXTRA, true)
        for (key in SHOWCASE_INTENT_EXTRAS) {
          intent.getStringExtra(key)?.let { replacement.putExtra(key, it) }
        }
        activity.setIntent(replacement)
        true
      }
    }
  }

  private fun compressText(text: String): ByteArray {
    val data = ByteArrayOutputStream()
    GZIPOutputStream(data).use { it.write(text.toByteArray()) }
    return data.toByteArray()
  }

  private fun decompressText(data: ByteArray): String =
    GZIPInputStream(data.inputStream()).bufferedReader().use { it.readText() }
}

private const val LAUNCH_INTENT_CONSUMED_EXTRA = "com.cheche.checode.LAUNCH_INTENT_CONSUMED"
private val SHOWCASE_INTENT_EXTRAS = listOf("showcasePairingUrl", "showcaseScene", "showcaseTheme")

// Android 10+ lets apps add their own media without a storage permission.
@RequiresApi(Build.VERSION_CODES.Q)
private fun saveMediaToLibrary(context: Context, source: Uri, mimeType: String, name: String) {
  val isVideo = mimeType.startsWith("video/", ignoreCase = true)
  val collection = if (isVideo) {
    MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
  } else {
    MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
  }
  val relativePath = if (isVideo) {
    "${Environment.DIRECTORY_MOVIES}/CheCode"
  } else {
    "${Environment.DIRECTORY_PICTURES}/CheCode"
  }
  val resolver = context.contentResolver
  val values = ContentValues().apply {
    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
    put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
    put(MediaStore.MediaColumns.IS_PENDING, 1)
  }
  val target = resolver.insert(collection, values)
    ?: error("Could not create the media file in ${if (isVideo) "Movies" else "Pictures"}.")
  runCatching {
    val input = resolver.openInputStream(source) ?: error("The media file is no longer available.")
    input.use { from ->
      val output = resolver.openOutputStream(target) ?: error("Could not write the media file.")
      output.use { from.copyTo(it) }
    }
    resolver.update(
      target,
      ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
      null,
      null
    )
  }.onFailure { resolver.delete(target, null, null) }.getOrThrow()
}
