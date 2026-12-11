/**
 * Host half of the DSH AGO "推理模型" (reasoning modes) bundle.
 *
 * The bundle's only contribution is a Client row inside the official
 * Settings → General → "聊天体验" group (`settings.general.group.display.item`).
 * The Client module (`./client.js`) owns the rendering, and the selected tier is
 * persisted through the start.js same-origin route `/__dshago/mode` into
 * `control/profile.json` — the file `control/hook.mjs` and the deep-control
 * launchers read. An empty Host face is therefore intended: the package exists
 * so the Client module becomes a Loader row and is served to the browser.
 *
 * Why not a Host service / `ctx.remote` namespace: a Host-owned Remote namespace
 * needs the typert protocol, zod request schemas and generated remote-client
 * typings (`@deepseek-ai/dsh-typert-protocol`), which is far more machinery than
 * this single selector justifies. The same-origin route keeps one writer and one
 * file, and works on the App's loopback-only reverse proxy.
 */
export function apply() {}
