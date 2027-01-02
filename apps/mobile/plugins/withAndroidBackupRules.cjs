const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="sharedpref" path="." />
  </cloud-backup>
  <device-transfer>
    <exclude domain="sharedpref" path="." />
  </device-transfer>
</data-extraction-rules>
`;

// Disable Android Auto Backup and API 31+ D2D transfer for SecureStore prefs so restored blobs
// never arrive without their hardware Keystore keys and fail decryption on first launch.
module.exports = function withAndroidBackupRules(config) {
  let next = withDangerousMod(config, [
    "android",
    (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, "checode_data_extraction_rules.xml"),
        DATA_EXTRACTION_RULES_XML,
        "utf8",
      );
      return modConfig;
    },
  ]);

  next = withAndroidManifest(next, (nextConfig) => {
    const application = nextConfig.modResults.manifest.application?.[0];
    if (application == null) {
      throw new Error(
        "withAndroidBackupRules: AndroidManifest.xml is missing the application element.",
      );
    }
    application.$ ??= {};
    application.$["android:allowBackup"] = "false";
    application.$["android:fullBackupContent"] = "false";
    application.$["android:dataExtractionRules"] = "@xml/checode_data_extraction_rules";
    return nextConfig;
  });

  return next;
};
