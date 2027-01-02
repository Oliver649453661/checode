import { pullRequestArtifactDocument } from "@cheche/shared/pullRequestArtifact";
import { Platform } from "react-native";
import { WebView } from "react-native-webview";

// Sizing runs inside the opaque sandbox. The parent never reads or executes artifact content.
const FIT_ARTIFACT = `<style>img,video,canvas,svg{max-width:100%;height:auto}</style>
<script>(()=>{const fit=()=>{const root=document.documentElement,body=document.body;
if(!body||!root.clientWidth)return;body.style.zoom="1";
const width=Math.max(root.scrollWidth,body.scrollWidth);
if(width>root.clientWidth)body.style.zoom=String(root.clientWidth/width)};
addEventListener("load",fit);addEventListener("resize",fit);document.fonts?.ready.then(fit);fit()})()</script>`;
const SOURCE_WRAP = "<style>pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>";

export function ArtifactWebView({
  html,
  preview,
}: {
  readonly html: string;
  readonly preview: boolean;
}) {
  // Android's incognito setter deletes cookies for every WebView in the process.
  return (
    <WebView
      key={preview ? "preview" : "source"}
      source={{
        html:
          pullRequestArtifactDocument(preview ? html + FIT_ARTIFACT : html, preview) + SOURCE_WRAP,
      }}
      javaScriptEnabled={preview}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      javaScriptCanOpenWindowsAutomatically={false}
      domStorageEnabled={false}
      mixedContentMode="never"
      thirdPartyCookiesEnabled={false}
      incognito={Platform.OS === "ios"}
      cacheEnabled={false}
      nestedScrollEnabled
      originWhitelist={["*"]}
      onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url === "about:srcdoc"}
    />
  );
}
