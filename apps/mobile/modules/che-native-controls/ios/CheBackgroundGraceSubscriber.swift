import Darwin
import ExpoModulesCore
import Foundation
import UIKit

/// Tracks monotonic background duration (including device sleep) synchronously on main.
internal enum CheBackgroundDurationTracker {
  private static let lock = NSLock()
  private static var backgroundedAtMs: Double?
  private static var completedDurationMs: Double?

  private static func monotonicBootTimeMs() -> Double {
    let nanos = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
    if nanos > 0 {
      return Double(nanos) / 1_000_000.0
    }
    return Date().timeIntervalSince1970 * 1_000.0
  }

  static func didEnterBackground() {
    let now = monotonicBootTimeMs()
    lock.withLock {
      if backgroundedAtMs == nil {
        backgroundedAtMs = now
      }
      completedDurationMs = nil
    }
  }

  static func didBecomeActive() {
    let now = monotonicBootTimeMs()
    lock.withLock {
      if let started = backgroundedAtMs {
        completedDurationMs = max(0, now - started)
        backgroundedAtMs = nil
      } else {
        completedDurationMs = nil
      }
    }
  }

  static func lastBackgroundDurationMs() -> Double? {
    lock.withLock { completedDurationMs }
  }
}

public final class CheBackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private var task = UIBackgroundTaskIdentifier.invalid

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    if application.applicationState == .background {
      CheBackgroundDurationTracker.didEnterBackground()
    }
    return true
  }

  public func applicationWillResignActive(_ application: UIApplication) {
    guard task == .invalid else { return }
    task = application.beginBackgroundTask(withName: "Che connection grace") { [weak self] in
      self?.endTask(application)
    }
  }

  public func applicationDidEnterBackground(_ application: UIApplication) {
    CheBackgroundDurationTracker.didEnterBackground()
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    CheBackgroundDurationTracker.didBecomeActive()
    endTask(application)
  }

  private func endTask(_ application: UIApplication) {
    guard task != .invalid else { return }
    application.endBackgroundTask(task)
    task = .invalid
  }
}
