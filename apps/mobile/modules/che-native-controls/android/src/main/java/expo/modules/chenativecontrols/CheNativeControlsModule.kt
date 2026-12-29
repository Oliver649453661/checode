package expo.modules.chenativecontrols

import android.app.Activity
import android.app.Application
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.text.format.DateFormat
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.net.URI
import java.util.Collections
import java.util.IdentityHashMap

class CheNativeControlsModule : Module() {
  private var filePreviewPromise: Promise? = null

  @Suppress("TooGenericExceptionCaught") // Clear the pending promise before rethrowing.
  override fun definition() = ModuleDefinition {
    Name("CheNativeControls")

    OnCreate {
      ensureBackgroundDurationTracker()
    }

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

    Function("getLastBackgroundDurationMs") {
      ensureBackgroundDurationTracker()
      AndroidBackgroundDurationTracker.lastBackgroundDurationMs
    }

    AsyncFunction("generateDpopKey") { CheDpopKeys.generate() }

    AsyncFunction("dpopKeyMatches") { privateKey: ByteArray, publicKey: ByteArray ->
      CheDpopKeys.matches(privateKey, publicKey)
    }

    AsyncFunction("signDpop") { key: ByteArray, input: ByteArray -> CheDpopKeys.sign(key, input) }

    AsyncFunction("openFile") { uri: String, mimeType: String, promise: Promise ->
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

    AsyncFunction("saveImageToLibrary") { uri: String, mimeType: String, name: String ->
      val context = appContext.reactContext ?: error("The app is not active.")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        saveImageToPictures(context, Uri.parse(uri), mimeType, name)
      } else {
        error("Saving images needs Android 10 or later.")
      }
    }

    OnActivityResult { _, (requestCode) ->
      if (requestCode == 7343) {
        filePreviewPromise?.resolve(null)
        filePreviewPromise = null
      }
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

  private fun ensureBackgroundDurationTracker() {
    val application = appContext.reactContext?.applicationContext as? Application ?: return
    AndroidBackgroundDurationTracker.ensureInitialized(application, appContext.currentActivity)
  }
}

/**
 * Tracks monotonic background duration across Activity transitions using a real Set<Activity>,
 * avoiding headless-launch drift while counting deep sleep via SystemClock.elapsedRealtime().
 */
private object AndroidBackgroundDurationTracker {
  private val lock = Any()
  private var initialized = false
  private val startedActivities: MutableSet<Activity> =
    Collections.newSetFromMap(IdentityHashMap())
  private var backgroundedAtMs: Long? = null
  private var completedDurationMs: Double? = null

  val lastBackgroundDurationMs: Double?
    get() = synchronized(lock) { completedDurationMs }

  fun ensureInitialized(application: Application, currentActivity: Activity?) {
    val shouldRegister = synchronized(lock) {
      if (currentActivity != null && !currentActivity.isFinishing && !currentActivity.isDestroyed) {
        startedActivities.add(currentActivity)
      }
      if (initialized) {
        false
      } else {
        initialized = true
        true
      }
    }
    if (!shouldRegister) return
    application.registerActivityLifecycleCallbacks(
      object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit

        override fun onActivityStarted(activity: Activity) {
          val nowMs = SystemClock.elapsedRealtime()
          synchronized(lock) {
            val wasEmpty = startedActivities.isEmpty()
            startedActivities.add(activity)
            if (wasEmpty) {
              val started = backgroundedAtMs
              completedDurationMs = if (started != null) {
                (nowMs - started).coerceAtLeast(0L).toDouble()
              } else {
                null
              }
              backgroundedAtMs = null
            }
          }
        }

        override fun onActivityResumed(activity: Activity) {
          synchronized(lock) { startedActivities.add(activity) }
        }

        override fun onActivityPaused(activity: Activity) = Unit

        override fun onActivityStopped(activity: Activity) {
          val nowMs = SystemClock.elapsedRealtime()
          synchronized(lock) {
            startedActivities.remove(activity)
            if (!activity.isChangingConfigurations && startedActivities.isEmpty()) {
              backgroundedAtMs = nowMs
              completedDurationMs = null
            }
          }
        }

        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

        override fun onActivityDestroyed(activity: Activity) {
          synchronized(lock) { startedActivities.remove(activity) }
        }
      },
    )
  }
}

// Android 10+ lets apps add their own media without a storage permission.
@RequiresApi(Build.VERSION_CODES.Q)
private fun saveImageToPictures(context: Context, source: Uri, mimeType: String, name: String) {
  val resolver = context.contentResolver
  val values = ContentValues().apply {
    put(MediaStore.Images.Media.DISPLAY_NAME, name)
    put(MediaStore.Images.Media.MIME_TYPE, mimeType)
    put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/CheCode")
    put(MediaStore.Images.Media.IS_PENDING, 1)
  }
  val target = resolver.insert(
    MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY),
    values
  ) ?: error("Could not create the image in Pictures.")
  runCatching {
    val input = resolver.openInputStream(source) ?: error("The image is no longer available.")
    input.use { from ->
      val output = resolver.openOutputStream(target) ?: error("Could not write the image.")
      output.use { from.copyTo(it) }
    }
    resolver.update(
      target,
      ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) },
      null,
      null
    )
  }.onFailure { resolver.delete(target, null, null) }.getOrThrow()
}
