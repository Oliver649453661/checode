const { withProjectBuildGradle } = require("expo/config-plugins");

const SUBPROJECT_CMAKE_BLOCK = `
subprojects { subproject ->
  def configuredCmakeVersion = rootProject.findProperty('android.cmakeVersion')?.toString()
  if (configuredCmakeVersion) {
    subproject.pluginManager.withPlugin('com.android.library') {
      def androidComponentsExt = subproject.extensions.findByName('androidComponents')
      if (androidComponentsExt != null) {
        androidComponentsExt.finalizeDsl { androidExt ->
          if (androidExt.externalNativeBuild?.cmake?.path != null) {
            androidExt.externalNativeBuild.cmake.version = configuredCmakeVersion
          }
        }
      }
    }
  }
}
`;

// Aligns third-party Android library CMake versions with android.cmakeVersion (e.g. 3.31.6) so
// Windows pnpm long paths do not hit Ninja 1.10's MAX_PATH manifest-dirty loop from CMake 3.22.1.
module.exports = function withAndroidSubprojectCmakeVersion(config) {
  return withProjectBuildGradle(config, (nextConfig) => {
    const contents = nextConfig.modResults.contents;
    if (contents.includes("configuredCmakeVersion")) {
      return nextConfig;
    }
    nextConfig.modResults.contents = `${contents.trimEnd()}\n${SUBPROJECT_CMAKE_BLOCK}`;
    return nextConfig;
  });
};
