/**
 * Host half of the DSH AGO Android update bundle.
 *
 * The bundle's only contribution is a Client row inside the official
 * Settings → General → "Version & updates" group; the Client module
 * (`./client.js`) owns the rendering, and the update operations run through the
 * DSH AGO control-service bridge, not through this Host plugin. An empty Host
 * face is therefore intended: the package exists so the Client module becomes a
 * Loader row and is served to the browser.
 */
export function apply() {}
