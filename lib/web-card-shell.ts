export const WEB_CARD_MAX_HEIGHT = 720;
export const WEB_CARD_READY_TIMEOUT_MS = 5000;
export const WEB_CARD_MAX_MESSAGE_CHARS = 512 * 1024;

export const WEB_CARD_THEME_VARIABLES = [
  "--bg",
  "--bg-panel",
  "--bg-subtle",
  "--bg-hover",
  "--bg-selected",
  "--border",
  "--text",
  "--text-muted",
  "--text-dim",
  "--accent",
  "--font-ui",
  "--font-mono",
] as const;

export type WebCardTool = {
  toolCallId: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "error";
  result?: { content: unknown; details?: unknown };
};

export type WebCardSnapshot = {
  tool?: WebCardTool;
  props?: unknown;
  theme: Record<string, string>;
  colorScheme: "light" | "dark";
  locale: string;
  waiting: boolean;
};

export type WebCardHostMessage =
  | { type: "pi-web-card:init"; code: string; card: WebCardSnapshot }
  | { type: "pi-web-card:update"; card: WebCardSnapshot };

export type WebCardFrameMessage =
  | { type: "pi-web-card:ready" }
  | { type: "pi-web-card:error"; message: string }
  | { type: "pi-web-card:resize"; height: number }
  | { type: "pi-web-card:answer"; value?: unknown; cancelled?: boolean }
  | { type: "pi-web-card:message"; message: unknown };

function frameJson(value: unknown): { ok: true; value: unknown } | { ok: false } {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (serialized !== undefined && serialized.length > WEB_CARD_MAX_MESSAGE_CHARS) return { ok: false };
  return { ok: true, value: serialized === undefined ? undefined : JSON.parse(serialized) };
}

export function parseWebCardFrameMessage(data: unknown): WebCardFrameMessage | null {
  if (!data || typeof data !== "object") return null;
  const message = data as { type?: unknown; message?: unknown; height?: unknown; cancelled?: unknown };
  switch (message.type) {
    case "pi-web-card:ready":
      return { type: "pi-web-card:ready" };
    case "pi-web-card:error":
      return {
        type: "pi-web-card:error",
        message: typeof message.message === "string" ? message.message.slice(0, 2000) : "Card failed",
      };
    case "pi-web-card:resize":
      return typeof message.height === "number" && Number.isFinite(message.height)
        ? { type: "pi-web-card:resize", height: Math.max(0, Math.ceil(message.height)) }
        : null;
    case "pi-web-card:answer": {
      if (message.cancelled === true) return { type: "pi-web-card:answer", cancelled: true };
      const value = frameJson((data as { value?: unknown }).value);
      return value.ok ? { type: "pi-web-card:answer", value: value.value } : null;
    }
    case "pi-web-card:message": {
      const value = frameJson((data as { message?: unknown }).message);
      return value.ok && value.value !== undefined ? { type: "pi-web-card:message", message: value.value } : null;
    }
    default:
      return null;
  }
}

export const WEB_CARD_SHELL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const SHELL_SCRIPT = `
(function () {
  var root = document.getElementById("card");
  var api = null;
  var state = null;
  var started = false;
  var lastHeight = -1;
  function post(message) { parent.postMessage(message, "*"); }
  function applyTheme(snapshot) {
    var style = document.documentElement.style;
    var theme = snapshot.theme || {};
    Object.keys(theme).forEach(function (name) { style.setProperty(name, theme[name]); });
    style.colorScheme = snapshot.colorScheme === "dark" ? "dark" : "light";
    document.documentElement.lang = snapshot.locale || "";
  }
  function card(snapshot) {
    return {
      el: root,
      tool: snapshot.tool,
      props: snapshot.props,
      theme: snapshot.theme,
      colorScheme: snapshot.colorScheme,
      locale: snapshot.locale,
      waiting: snapshot.waiting === true,
      done: function (value) {
        if (!state || !state.waiting) return false;
        state = Object.assign({}, state, { waiting: false });
        post({ type: "pi-web-card:answer", value: value });
        return true;
      },
      cancel: function () {
        if (!state || !state.waiting) return false;
        state = Object.assign({}, state, { waiting: false });
        post({ type: "pi-web-card:answer", cancelled: true });
        return true;
      },
      send: function (message) {
        if (!state || !state.waiting) return false;
        post({ type: "pi-web-card:message", message: message });
        return true;
      }
    };
  }
  function measure() {
    var height = Math.ceil(root.getBoundingClientRect().height);
    if (height !== lastHeight) { lastHeight = height; post({ type: "pi-web-card:resize", height: height }); }
  }
  function fail(error) {
    post({ type: "pi-web-card:error", message: String(error && error.message ? error.message : error) });
  }
  window.addEventListener("error", function (event) { fail(event.error || event.message); });
  window.addEventListener("unhandledrejection", function (event) { fail(event.reason); });
  window.addEventListener("message", function (event) {
    if (event.source !== parent) return;
    var message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "pi-web-card:init" && !started) {
      started = true;
      state = message.card;
      applyTheme(state);
      var url = URL.createObjectURL(new Blob([message.code], { type: "text/javascript" }));
      import(url).then(function (module) {
        URL.revokeObjectURL(url);
        if (typeof module.default !== "function") throw new Error("A card module's default export must be a function");
        return module.default(card(state));
      }).then(function (handle) {
        api = handle && typeof handle === "object" ? handle : null;
        if (typeof ResizeObserver === "function") new ResizeObserver(measure).observe(root);
        measure();
        post({ type: "pi-web-card:ready" });
      }).catch(fail);
    } else if (message.type === "pi-web-card:update" && started) {
      state = message.card;
      applyTheme(state);
      try { if (api && typeof api.update === "function") api.update(card(state)); } catch (error) { fail(error); }
      measure();
    }
  });
})();
`;

const SHELL_STYLE = `
html, body { margin: 0; padding: 0; background: transparent; }
body { color: var(--text); font-family: var(--font-ui, system-ui, sans-serif); font-size: 13px; line-height: 1.5; }
#card { padding: 8px 10px; }
html.fill, html.fill body { height: 100%; }
html.fill #card { box-sizing: border-box; min-height: 100%; }
`;

export function webCardShellHtml(options: { fill?: boolean } = {}): string {
  return `<!doctype html><html${options.fill ? ` class="fill"` : ""}><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${WEB_CARD_SHELL_CSP}">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style>${SHELL_STYLE}</style></head>`
    + `<body><div id="card"></div><script>${SHELL_SCRIPT}</script></body></html>`;
}
