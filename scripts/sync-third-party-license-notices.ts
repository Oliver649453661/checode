import { syncThirdPartyLicenseNotices } from "./lib/third-party-licenses.ts";

const configFile = new URL("../packaging/licenses/notices.config.json", import.meta.url);

await syncThirdPartyLicenseNotices(configFile);
