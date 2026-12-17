import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.voicelog.mobile",
  appName: "Fennec",
  webDir: "../web/dist",
  android: {
    backgroundColor: "#0D0C0B",
    allowMixedContent: false,
  },
};

export default config;
