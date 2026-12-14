/**
 * Electron's `<webview>` tag, as the viewer's browser tabs use it (see
 * src/components/preview/BrowserTab.tsx). @types/react already lists the
 * tag in React.JSX.IntrinsicElements — its attributes in
 * WebViewHTMLAttributes, its element as an empty HTMLWebViewElement — so
 * only the element's methods are declared here: the subset of
 * Electron.WebviewTag the viewer calls. Every one of them needs the page
 * attached, i.e. after the first `dom-ready`.
 */
interface HTMLWebViewElement extends HTMLElement {
  getWebContentsId(): number;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  loadURL(url: string): Promise<void>;
  openDevTools(): void;
  getTitle(): string;
}
