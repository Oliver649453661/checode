const { withAppBuildGradle } = require("expo/config-plugins");

const RELEASE_SIGNING_BLOCK = `
        release {
            def keystorePath = System.getenv("CHECODE_ANDROID_KEYSTORE_FILE")
            if (keystorePath && file(keystorePath).exists()) {
                storeFile file(keystorePath)
                storePassword System.getenv("CHECODE_ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("CHECODE_ANDROID_KEY_ALIAS")
                keyPassword System.getenv("CHECODE_ANDROID_KEY_PASSWORD")
            }
        }`;

// Wires optional env-driven release signing into android/app/build.gradle without baking secrets
// into the repository. Falls back cleanly to debug signing when no release keystore env is set.
module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    let contents = nextConfig.modResults.contents;
    if (contents.includes("CHECODE_ANDROID_KEYSTORE_FILE")) {
      return nextConfig;
    }

    const debugBlockPattern = /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\n\s*\})/;
    if (!debugBlockPattern.test(contents)) {
      throw new Error(
        "withAndroidReleaseSigning: could not locate signingConfigs.debug in app/build.gradle.",
      );
    }
    contents = contents.replace(debugBlockPattern, `$1${RELEASE_SIGNING_BLOCK}`);

    const releaseSigningPattern =
      /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/;
    if (!releaseSigningPattern.test(contents)) {
      throw new Error(
        "withAndroidReleaseSigning: could not locate buildTypes.release signingConfig in app/build.gradle.",
      );
    }
    contents = contents.replace(
      releaseSigningPattern,
      '$1signingConfig (System.getenv("CHECODE_ANDROID_KEYSTORE_FILE") && file(System.getenv("CHECODE_ANDROID_KEYSTORE_FILE")).exists() ? signingConfigs.release : signingConfigs.debug)',
    );

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};
