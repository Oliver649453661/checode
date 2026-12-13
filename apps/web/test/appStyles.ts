import appCss from "~/index.css?inline";

// The real app constrains virtual lists to the viewport. In an unstyled test
// document each measured row instead grows the list's parent again.
export function installAppStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}
