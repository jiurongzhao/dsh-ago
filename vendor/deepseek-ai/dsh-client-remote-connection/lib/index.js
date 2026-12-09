import { isIPv4 } from "node:net";
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import { credentialKey } from "@deepseek-ai/dsh-credentials";
import { normalizeBindAddress } from "@deepseek-ai/dsh-host-webserver";
import { z as z$1 } from "zod";
//#region lib/types/base64.js
/** Canonical URL-safe credentials for Node and Preview's Buffer implementation. */
/**
* Encode bytes without padding, using Buffer encodings supported by Preview.
* @param bytes - credential or signed payload bytes.
* @returns canonical URL-safe base64 text.
*/
function encodeBase64Url(bytes) {
	return Buffer.from(bytes).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
/**
* Decode only canonical, nonempty URL-safe base64 text.
* @param value - untrusted credential or signed payload text.
* @returns decoded bytes, or undefined for invalid alphabet, padding, or trailing bits.
*/
function decodeBase64Url(value) {
	if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) return void 0;
	const padding = "=".repeat((4 - value.length % 4) % 4);
	const bytes = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/") + padding, "base64");
	return encodeBase64Url(bytes) === value ? bytes : void 0;
}
//#endregion
//#region lib/types/login-tickets.js
/** One service-owned, single-use browser login invitation. */
/** One outstanding invitation; regeneration replaces it without retaining credentials. */
var LoginTickets = class {
	ticket;
	/**
	* Replace the outstanding invitation with a fresh random credential.
	* @param root - advertised application directory URL.
	* @param lifetimeMs - validated invitation lifetime.
	* @returns the only response carrying the plaintext credential.
	*/
	create(root, lifetimeMs) {
		const token = encodeBase64Url(randomBytes(32));
		const id = brandString(randomUUID());
		const expiresAt = Date.now() + lifetimeMs;
		const url = new URL(root);
		if (!url.pathname.endsWith("/")) url.pathname += "/";
		url.search = "?login=qr";
		url.hash = token;
		if (Buffer.byteLength(url.href, "utf8") > 2331) throw new RemoteError("remote-connection/url-too-long", "The application URL exceeds QR code capacity.", {});
		this.ticket = {
			kind: "pending",
			id,
			expiresAt,
			digest: digest(token)
		};
		return {
			id,
			url: url.href,
			lifetimeMs
		};
	}
	/**
	* Read an invitation without revealing its credential.
	* @param id - requested invitation, or null to read no invitation.
	* @returns current state; an identifier displaced by regeneration is replaced.
	*/
	state(id) {
		if (id === null) return "none";
		this.expire();
		return this.ticket?.id === id ? this.ticket.kind : "replaced";
	}
	/**
	* Invalidate only the named invitation; stale cancellation cannot cancel a replacement.
	* @param id - invitation to cancel.
	*/
	cancel(id) {
		this.expire();
		const ticket = this.ticket;
		if (ticket?.id === id && ticket.kind === "pending") this.ticket = {
			kind: "cancelled",
			id,
			expiresAt: ticket.expiresAt
		};
	}
	/**
	* Atomically validate and consume the credential before issuing a browser session.
	* @param token - credential supplied by the anonymous HTTP exchange.
	* @returns true for its sole successful exchange; all other attempts leave it unusable or unchanged.
	*/
	consume(token) {
		this.expire();
		const ticket = this.ticket;
		if (ticket?.kind !== "pending" || !timingSafeEqual(ticket.digest, digest(token))) return false;
		this.ticket = {
			kind: "used",
			id: ticket.id,
			expiresAt: ticket.expiresAt
		};
		return true;
	}
	/** Remove the outstanding credential when its owning plugin unloads. */
	dispose() {
		this.ticket = void 0;
	}
	expire() {
		const ticket = this.ticket;
		if (ticket?.kind === "pending" && Date.now() >= ticket.expiresAt) this.ticket = {
			kind: "expired",
			id: ticket.id,
			expiresAt: ticket.expiresAt
		};
	}
};
function digest(token) {
	return createHash("sha256").update(token).digest();
}
//#endregion
//#region lib/types/host-route.js
const HEADERS = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};
/**
* Identify the explicit QR mode without accepting mixed Token credentials.
* @param url - application root URL whose query selects the login mode.
* @returns whether exactly one login parameter selects QR exchange without a Token query.
*/
function isQrLogin(url) {
	const modes = url.searchParams.getAll("login");
	return modes.length === 1 && modes[0] === "qr" && !url.searchParams.has("token");
}
/**
* Redeem a raw base64url credential after anonymous source admission.
* The POST is bound to the advertised authority; only a successful one-use
* exchange receives a Remote browser cookie.
* @param route - owning service's current availability and credential consumer.
* @param request - incoming request with an at-most-43-byte credential body.
* @param response - HTTP response owned through completion.
*/
async function handleLogin(route, request, response) {
	const root = new URL(route.root);
	if (new URL(`${root.protocol}//${request.headers.host}`).host !== root.host) {
		response.writeHead(403, HEADERS);
		response.end();
		return;
	}
	if (!route.available) {
		response.writeHead(403, HEADERS);
		response.end();
		return;
	}
	if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "text/plain") {
		response.writeHead(400, HEADERS);
		response.end();
		return;
	}
	const declaredLength = request.headers["content-length"];
	if (declaredLength !== void 0 && Number(declaredLength) > 43) {
		response.writeHead(413, {
			...HEADERS,
			connection: "close"
		});
		response.end();
		request.destroy();
		return;
	}
	const chunks = [];
	let received = 0;
	try {
		for await (const chunk of request) {
			const bytes = chunk;
			received += bytes.byteLength;
			if (received > 43) {
				response.writeHead(413, {
					...HEADERS,
					connection: "close"
				});
				response.end();
				request.destroy();
				return;
			}
			chunks.push(bytes);
		}
	} catch (_readFailure) {
		if (!response.destroyed && !response.headersSent) {
			response.writeHead(410, HEADERS);
			response.end();
		}
		return;
	}
	if (route.signal.aborted || response.destroyed) return;
	const token = Buffer.concat(chunks).toString("utf8");
	if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
		response.writeHead(400, HEADERS);
		response.end();
		return;
	}
	if (!route.consume(token)) {
		response.writeHead(410, {
			...HEADERS,
			"content-type": "application/json; charset=utf-8"
		});
		response.end(JSON.stringify({ code: "invalid-or-expired" }));
		return;
	}
	const cookie = route.issueCookie(request);
	if (cookie === void 0) {
		response.writeHead(403, HEADERS);
		response.end();
		return;
	}
	const sessionCookie = root.protocol === "https:" && !cookie.includes("; Secure") ? `${cookie}; Secure` : cookie;
	response.writeHead(204, {
		...HEADERS,
		"set-cookie": sessionCookie
	});
	response.end();
}
//#endregion
//#region lib/types/remote-auth.js
/** Persistent Remote browser credentials, independent of Token authentication and runtime Peers. */
const RECORD_KEY = credentialKey("client-remote-connection", "browser-session");
const VERSION = 1;
const SECRET_BYTES = 32;
const DAY_MILLISECONDS = 864e5;
const MAX_DATE_MILLISECONDS = 864e13;
var RemoteAuthenticationError = class extends HarnessError {
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "RemoteAuthenticationError";
	}
};
function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readSecret(value) {
	if (value === void 0) return void 0;
	if (value.kind !== "grant" || !record(value.payload) || value.payload.version !== VERSION || Object.keys(value.payload).length !== 2 || typeof value.payload.secret !== "string") throw new RemoteAuthenticationError("Remote browser-session credentials have an unsupported format; restore the credential record before enabling Remote login.", "REMOTE_AUTH_CREDENTIAL_CORRUPT");
	const secret = decodeBase64Url(value.payload.secret);
	if (secret?.byteLength !== SECRET_BYTES) throw new RemoteAuthenticationError("Remote browser-session credentials contain an invalid signing key; restore the credential record before enabling Remote login.", "REMOTE_AUTH_CREDENTIAL_CORRUPT");
	return secret;
}
async function initializeSecret(credentials) {
	const payload = {
		version: VERSION,
		secret: encodeBase64Url(randomBytes(SECRET_BYTES))
	};
	let stored;
	try {
		stored = await credentials.modifyRecord(RECORD_KEY, (current) => {
			if (current !== void 0) {
				readSecret(current);
				return Promise.resolve(void 0);
			}
			return Promise.resolve({
				kind: "grant",
				payload
			});
		});
	} catch (error) {
		if (error instanceof HarnessError) throw error;
		throw new RemoteAuthenticationError("Remote browser-session credentials could not be loaded; check the credential provider before enabling Remote login.", "REMOTE_AUTH_CREDENTIAL_FAILED", { cause: error });
	}
	const secret = readSecret(stored);
	if (secret === void 0) throw new RemoteAuthenticationError("Remote browser-session credentials were not saved; configure a writable credential provider before enabling Remote login.", "REMOTE_AUTH_CREDENTIAL_UNAVAILABLE");
	return secret;
}
function header(headers, name) {
	if (headers instanceof Headers) return headers.get(name) ?? void 0;
	const value = headers[name];
	return typeof value === "string" ? value : void 0;
}
function audience(request, secure) {
	const host = header(request.headers, "host");
	if (host === void 0 || host.length === 0 || /[\s/\\?#@]/u.test(host)) return void 0;
	try {
		return new URL(`${secure ? "https:" : "http:"}//${host}`).origin;
	} catch (_invalidHost) {
		return;
	}
}
function cookieName(authority) {
	return `dsh-remote-${encodeBase64Url(createHash("sha256").update(authority).digest())}`;
}
function cookieValue(value, name) {
	let found;
	for (const part of value.split(";")) {
		const at = part.indexOf("=");
		if (at === -1 || part.slice(0, at).trim() !== name) continue;
		if (found !== void 0) return void 0;
		found = part.slice(at + 1).trim();
	}
	return found;
}
function parsePayload(body) {
	let value;
	try {
		value = JSON.parse(body.toString("utf8"));
	} catch (_invalidJson) {
		return;
	}
	if (!record(value) || Object.keys(value).length !== 4 || value.version !== VERSION || typeof value.authority !== "string" || typeof value.issuedAt !== "number" || !Number.isSafeInteger(value.issuedAt) || value.issuedAt < 0 || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) || value.expiresAt > MAX_DATE_MILLISECONDS) return void 0;
	return {
		version: VERSION,
		authority: value.authority,
		issuedAt: value.issuedAt,
		expiresAt: value.expiresAt
	};
}
/** A durable signing key and fixed cookie lifetime for the Remote authentication provider. */
var RemoteBrowserAuth = class RemoteBrowserAuth {
	secret;
	lifetimeMs;
	constructor(secret, lifetimeMs) {
		this.secret = secret;
		this.lifetimeMs = lifetimeMs;
	}
	/**
	* Load or atomically create Remote's signing key without changing an existing key.
	* @param credentials - persistent provider storing Remote's browser-session grant.
	* @param cookieMaxAgeDays - positive whole days for each credential's absolute lifetime.
	* @returns issuer and verifier whose credentials remain valid across plugin and process restarts until expiry.
	* @throws when the stored record is invalid, the provider fails, or the lifetime exceeds supported timestamps.
	*/
	static async create(credentials, cookieMaxAgeDays) {
		const lifetimeMs = cookieMaxAgeDays * DAY_MILLISECONDS;
		if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || !Number.isInteger(cookieMaxAgeDays) || Date.now() + lifetimeMs > MAX_DATE_MILLISECONDS) throw new RemoteAuthenticationError("Remote cookieMaxAgeDays must be positive whole days within the supported timestamp range.", "REMOTE_AUTH_INVALID_LIFETIME");
		return new RemoteBrowserAuth(await initializeSecret(credentials), lifetimeMs);
	}
	/**
	* Sign a Remote browser credential after the caller validates its invitation or approval.
	* @param request - request whose Host selects the signed audience; source policy is checked by the caller's route.
	* @param secure - whether the receiving listener serves HTTPS; selects the audience and Secure attribute.
	* @returns Set-Cookie, or undefined when Host cannot identify an audience. This method does not authenticate the caller.
	*/
	createSessionCookie(request, secure) {
		const authority = audience(request, secure);
		if (authority === void 0) return void 0;
		const issuedAt = Date.now();
		const expiresAt = issuedAt + this.lifetimeMs;
		const payload = {
			version: VERSION,
			authority,
			issuedAt,
			expiresAt
		};
		const signed = `v${VERSION}.${encodeBase64Url(Buffer.from(JSON.stringify(payload)))}`;
		const signature = encodeBase64Url(createHmac("sha256", this.secret).update(signed).digest());
		const cookie = `${cookieName(authority)}=${signed}.${signature}; Max-Age=${String(this.lifetimeMs / 1e3)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`;
		return secure ? `${cookie}; Secure` : cookie;
	}
	/**
	* Verify one Remote credential without changing its fixed expiry or allocating a Peer.
	* @param request - request carrying Host and Cookie; unrelated cookies are ignored.
	* @param secure - whether the receiving listener serves HTTPS; HTTP and HTTPS credentials are isolated.
	* @returns true only for one unambiguous, authentic, unexpired credential for this listener authority.
	*/
	isAuthenticated(request, secure) {
		const authority = audience(request, secure);
		const cookies = header(request.headers, "cookie");
		if (authority === void 0 || cookies === void 0) return false;
		const value = cookieValue(cookies, cookieName(authority));
		if (value === void 0) return false;
		const parts = value.split(".");
		const [version, body, signature] = parts;
		if (parts.length !== 3 || version !== `v${VERSION}` || body === void 0 || signature === void 0) return false;
		const supplied = decodeBase64Url(signature);
		const expected = createHmac("sha256", this.secret).update(`${version}.${body}`).digest();
		if (supplied?.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return false;
		const bytes = decodeBase64Url(body);
		if (bytes === void 0) return false;
		const payload = parsePayload(bytes);
		if (payload === void 0 || payload.authority !== authority) return false;
		const now = Date.now();
		return payload.issuedAt <= now && payload.expiresAt > now && payload.expiresAt > payload.issuedAt && payload.expiresAt - payload.issuedAt <= this.lifetimeMs;
	}
};
//#endregion
//#region lib/types/login-locales.js
/** Copy for Remote's anonymous pages, before Client plugins load. */
const loginLocales = {
	en: {
		pending: "Signing in…",
		invalid: "This QR code is invalid, expired, or already used. Generate a new code on a signed-in device, or use another sign-in method.",
		forbidden: "QR sign-in is blocked for this address. Use another sign-in method, or ask the Host operator to check access settings.",
		unavailable: "QR sign-in is unavailable. Use another sign-in method, or contact the Host operator.",
		failed: "QR sign-in failed. Use another sign-in method, or generate a new QR code on a signed-in device.",
		networkFailed: "Could not confirm QR sign-in. Check your connection and open the app to check, or use another sign-in method.",
		open: "Open the app",
		authenticationTitle: "Connect to this Host",
		authenticationDescription: "Use one of the methods below to sign in.",
		authenticationUnavailable: "No sign-in method is available. Contact the Host operator.",
		pairingScriptRequired: "JavaScript is required to request device pairing.",
		tokenLabel: "Enter a login token or link",
		tokenPlaceholder: "{url}?token=xxx",
		tokenPlaceholderFallbackUrl: "http://<ip>:<port>/",
		tokenHint: "On a signed-in device, copy the link from Settings → Remote connection and paste it here.",
		tokenInvalid: "This login token is invalid or expired. Paste a current token and try again.",
		tokenFailed: "Sign-in could not be confirmed. Try again or contact the Host operator.",
		tokenSubmit: "Continue",
		tokenPending: "Signing in…"
	},
	zh: {
		pending: "正在登录…",
		invalid: "此二维码无效、已过期或已使用，请在已登录的设备上生成新的二维码，或使用其他登录方式",
		forbidden: "此地址不允许扫码登录，请使用其他登录方式，或联系 Host 管理者检查访问设置",
		unavailable: "扫码登录暂不可用，请使用其他登录方式，或联系 Host 管理者",
		failed: "扫码登录失败，请使用其他登录方式，或在已登录的设备上生成新的二维码",
		networkFailed: "无法确认扫码登录结果，请检查网络并打开应用确认，或使用其他登录方式",
		open: "打开应用",
		authenticationTitle: "连接到此 Host",
		authenticationDescription: "请用以下任意方式验证登录",
		authenticationUnavailable: "没有可用的登录方式，请联系 Host 管理者",
		pairingScriptRequired: "申请设备配对需要启用 JavaScript",
		tokenLabel: "输入登录令牌或链接",
		tokenPlaceholder: "{url}?token=xxx",
		tokenPlaceholderFallbackUrl: "http://<ip>:<port>/",
		tokenHint: "在已登录设备的「设置 → 远程连接」中复制链接，粘贴到此处",
		tokenInvalid: "此登录令牌无效或已过期，请粘贴新的令牌后重试",
		tokenFailed: "无法确认登录结果，请重试或联系 Host 管理者",
		tokenSubmit: "继续",
		tokenPending: "正在登录…"
	}
};
//#endregion
//#region lib/types/login-page.js
/** Remote-owned anonymous login document, without Client boot data. */
const pageStyle = `
:root{color-scheme:light dark;font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei','Helvetica Neue',Helvetica,Arial,sans-serif);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;background:light-dark(#fafafa,#171717);color:light-dark(#222,#eee)}
body{margin:0;min-height:100dvh}
.page{display:flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:100dvh;padding:max(24px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
.card{display:flex;flex-direction:column;gap:12px;box-sizing:border-box;min-width:0;width:100%;max-width:360px}
.methods{display:grid;gap:24px}
.card:not(:has(.methods)),.methods>*{box-sizing:border-box;min-width:0;padding:24px;border:.5px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:var(--dsw-radius-lg,12px);background:light-dark(#fff,#232324)}
h1{margin:0;font-size:20px;line-height:1.3;font-weight:500}
p{margin:0;font-size:14px;line-height:1.5;overflow-wrap:anywhere}
.description,.hint{color:color-mix(in srgb,currentColor 72%,transparent)}
form{display:flex;flex-direction:column;gap:12px;min-width:0}
form h2{margin:0;font-size:14px;line-height:1.5;font-weight:500}
form label{font:inherit;color:inherit}
input,button{box-sizing:border-box;min-width:0;min-height:44px;padding:8px 12px;font:inherit;font-size:14px;line-height:1.5;border-radius:8px}
input{width:100%;line-height:22px;color:inherit;background:light-dark(#fafafa,#1b1b1c);border:.5px solid color-mix(in srgb,currentColor 16%,transparent);outline:none}
input::placeholder{color:var(--dsw-alias-label-caption,light-dark(#adb2b8,#81858c));opacity:1}
input:focus{border-color:var(--dsw-alias-state-business-primary,light-dark(#4176e6,#7aaaff))}
input[aria-invalid='true']{border:1px solid light-dark(#ec1313,#f25a5a)}
.error{font-size:13px;line-height:1.5;color:light-dark(#ec1313,#f25a5a)}
.error:empty{display:none}
.notice{display:flex;flex-direction:column;gap:8px;padding:12px;border:.5px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:8px;background:light-dark(#f5f5f5,#2a2a2b)}
.notice[hidden]{display:none}
.notice[data-state="error"]{color:light-dark(#a10c0c,#ffb3b3);border-color:light-dark(#f5b5b5,#8c3030);background:light-dark(#fff3f3,#381e1e)}
.notice a{padding:0;font-size:13px}
button{cursor:pointer;font-weight:500;color:light-dark(#fff,#222);background:light-dark(#222,#eee);border:0}
button:disabled{cursor:wait;opacity:.6}
a{color:inherit;text-underline-offset:3px;padding:8px 0;font-size:14px;line-height:1.5}
button:focus-visible,a:focus-visible{outline:2px solid currentColor;outline-offset:2px}
@media(hover:hover){button:not(:disabled):hover{background:light-dark(#3c3c3d,#d4d4d4)}}
@media(pointer:coarse){input{font-size:16px;line-height:24px}}
`;
function scriptJson(value) {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}
function documentHtml(title, content, script, pairingEnabled = false) {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>${title}</title><style>${pageStyle}</style></head><body><main class="page"><section class="card" aria-labelledby="title">${content}</section></main><script>${script}<\/script>${pairingEnabled ? "<script defer src=\"./pairing/client.js\"><\/script>" : ""}</body></html>`;
}
/**
* Submit a Token through its own HTTP exchange without starting Client plugins.
* Failed submissions remain on this page; page departure cancels an in-flight request.
* @param locales - public copy embedded beside the entry.
* @param exchangeQr - QR exchange initializer embedded with this function; defaults to the root-entry handler.
*/
function enterAuthenticationPage(locales, exchangeQr = enterBrowser) {
	const language = navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
	const t = locales[language];
	document.documentElement.lang = language;
	document.title = t.authenticationTitle;
	const title = document.getElementById("title");
	title.textContent = t.authenticationTitle;
	const form = document.getElementById("token-form");
	const description = document.getElementById("description");
	description.textContent = form === null && document.querySelector("dsh-device-pairing") === null ? t.authenticationUnavailable : t.authenticationDescription;
	const clean = new URL(location.href);
	clean.searchParams.delete("token");
	history.replaceState(null, "", clean);
	if (form !== null) {
		const input = document.getElementById("token");
		const error = document.getElementById("token-error");
		const submit = document.getElementById("token-submit");
		const label = document.getElementById("token-label");
		const hint = document.getElementById("token-hint");
		label.textContent = t.tokenLabel;
		input.placeholder = t.tokenPlaceholder.replace("{url}", () => `${clean.origin}${clean.pathname}`);
		hint.textContent = t.tokenHint;
		submit.textContent = t.tokenSubmit;
		input.addEventListener("input", () => {
			input.removeAttribute("aria-invalid");
			error.textContent = "";
		});
		let pending;
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			if (pending !== void 0) return;
			let token = input.value.trim();
			if (!/^[A-Za-z0-9_-]{43}$/.test(token)) try {
				const values = new URL(token).searchParams.getAll("token");
				token = values.length === 1 ? values.join("") : "";
			} catch (_invalidUrl) {
				token = "";
			}
			if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
				error.textContent = t.tokenInvalid;
				input.setAttribute("aria-invalid", "true");
				return;
			}
			const target = new URL(form.action);
			target.searchParams.set("token", token);
			const lifetime = new AbortController();
			const abort = lifetime.abort.bind(lifetime, void 0);
			window.addEventListener("pagehide", abort, { once: true });
			pending = lifetime;
			submit.disabled = true;
			submit.textContent = t.tokenPending;
			form.setAttribute("aria-busy", "true");
			error.textContent = "";
			input.removeAttribute("aria-invalid");
			fetch(target.href, {
				method: "GET",
				credentials: "same-origin",
				cache: "no-store",
				redirect: "follow",
				signal: lifetime.signal
			}).then((response) => {
				if (lifetime.signal.aborted) return;
				if (response.status === 200) location.replace("./");
				else {
					error.textContent = response.status === 401 ? t.tokenInvalid : t.tokenFailed;
					if (response.status === 401) input.setAttribute("aria-invalid", "true");
				}
			}).catch(() => {
				if (!lifetime.signal.aborted) error.textContent = t.tokenFailed;
			}).finally(() => {
				window.removeEventListener("pagehide", abort);
				pending = void 0;
				submit.disabled = false;
				submit.textContent = t.tokenSubmit;
				form.removeAttribute("aria-busy");
			});
		});
	}
	exchangeQr(locales);
}
/**
* Render Remote's root login page, without a Token value or private boot data.
* @param options - Token login and device-pairing availability.
* @returns sign-in cards with titles and descriptions above controls, below the shared heading and QR feedback.
*/
function renderAuthenticationPage(options) {
	const t = loginLocales.en;
	const placeholder = t.tokenPlaceholder.replace("{url}", t.tokenPlaceholderFallbackUrl);
	const tokenForm = options.tokenLoginEnabled ? `<form id="token-form" action="./" method="get" aria-labelledby="token-title"><h2 id="token-title"><label id="token-label" for="token">${t.tokenLabel}</label></h2><p id="token-hint" class="hint">${t.tokenHint}</p><input id="token" type="password" name="token" placeholder="${placeholder}" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="token-hint token-error"><p id="token-error" class="error" role="alert"></p><button id="token-submit" type="submit">${t.tokenSubmit}</button></form>` : "";
	const pairing = options.pairingEnabled ? `<dsh-device-pairing><noscript><p>${t.pairingScriptRequired}</p></noscript></dsh-device-pairing>` : "";
	const methods = tokenForm || pairing ? `<div class="methods">${tokenForm}${pairing}</div>` : "";
	const content = `<h1 id="title">${t.authenticationTitle}</h1><p id="description" class="description">${options.tokenLoginEnabled || options.pairingEnabled ? t.authenticationDescription : t.authenticationUnavailable}</p><div id="qr-notice" class="notice" hidden><p id="status" role="status"></p><a id="open" href="./" hidden>${t.open}</a></div>${methods}`;
	return documentHtml(t.authenticationTitle, content, `(${enterAuthenticationPage.toString()})(${scriptJson(loginLocales)},(${enterBrowser.toString()}))`, options.pairingEnabled);
}
/**
* Exchange an invitation fragment while retaining the ordinary sign-in choices.
* @param locales - copy embedded with the root-page initializer.
*/
function enterBrowser(locales) {
	const current = new URL(location.href);
	const token = current.hash.slice(1);
	if (current.searchParams.get("login") !== "qr" && token.length === 0) return;
	const clean = new URL(current.pathname, current);
	history.replaceState(null, "", clean);
	const target = new URL(clean);
	target.searchParams.set("login", "qr");
	const t = locales[document.documentElement.lang === "zh" ? "zh" : "en"];
	const notice = document.getElementById("qr-notice");
	const status = document.getElementById("status");
	const open = document.getElementById("open");
	notice.hidden = false;
	open.textContent = t.open;
	const { showError } = { showError(message, checkApp = false) {
		status.textContent = message;
		status.setAttribute("role", "alert");
		notice.dataset.state = "error";
		open.hidden = !checkApp;
	} };
	if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
		showError(t.invalid);
		return;
	}
	status.textContent = t.pending;
	const lifetime = new AbortController();
	const abort = lifetime.abort.bind(lifetime, void 0);
	window.addEventListener("pagehide", abort, { once: true });
	fetch(`${target.pathname}${target.search}`, {
		method: "POST",
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers: { "content-type": "text/plain" },
		body: token,
		signal: lifetime.signal
	}).then((response) => {
		if (lifetime.signal.aborted) return;
		switch (response.status) {
			case 204:
				location.replace("./");
				break;
			case 410:
				showError(t.invalid);
				break;
			case 403:
				showError(t.forbidden);
				break;
			case 503:
				showError(t.unavailable);
				break;
			default: showError(t.failed);
		}
	}).catch(() => {
		if (!lifetime.signal.aborted) showError(t.networkFailed, true);
	}).finally(() => {
		window.removeEventListener("pagehide", abort);
	});
}
//#endregion
//#region lib/types/pairing-requests.js
/** Bounded, process-local requests and repeatable delivery of an approved browser Cookie. */
/** Owns one plugin activation's private request tickets and decisions. */
var PairingRequests = class {
	limits;
	records = /* @__PURE__ */ new Map();
	nextCreationAt = 0;
	/** @param limits - complete, validated request lifetime, capacity, and cadence. */
	constructor(limits) {
		this.limits = limits;
	}
	/**
	* Allocate one ticket; repeating its identity returns the retained ticket without renewing it.
	* Repeated creation cannot change an existing approval, denial, cancellation, or Cookie.
	* @param authority - normalized origin accepted by WebServer admission.
	* @param sourceIp - normalized IP observed on the creating connection, or null when unavailable.
	* @param credential - browser-generated identity and secret retained before the first HTTP request.
	* @returns ticket, or undefined on a credential conflict, creation rate limit, or full pool.
	*/
	create(authority, sourceIp, credential) {
		this.prune();
		const existing = this.records.get(credential.id);
		if (existing !== void 0) {
			if (existing.authority !== authority || !matches(credential.secret, existing.secret)) return void 0;
			return {
				...this.publicValue(existing),
				secret: existing.secret,
				pollIntervalMs: this.limits.pollIntervalMs
			};
		}
		const now = Date.now();
		if (now < this.nextCreationAt || this.records.size >= this.limits.maxRequests) return void 0;
		const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
		let code;
		do
			code = Array.from(randomBytes(8), (byte) => alphabet[byte & 31]).join("");
		while (Array.from(this.records.values()).some((record) => record.code === code));
		const record = {
			...credential,
			code,
			authority,
			sourceIp,
			expiresAt: now + this.limits.requestTtlMs,
			nextPollAt: now + this.limits.pollIntervalMs,
			outcome: { status: "pending" }
		};
		this.records.set(record.id, record);
		this.nextCreationAt = now + this.limits.requestIntervalMs;
		return {
			...this.publicValue(record),
			secret: record.secret,
			pollIntervalMs: this.limits.pollIntervalMs
		};
	}
	/**
	* Read only pending, unexpired requests without their private credentials.
	* @returns rows the owner can approve or deny.
	*/
	list() {
		this.prune();
		return Array.from(this.records.values()).filter((record) => record.outcome.status === "pending").map((record) => this.publicValue(record));
	}
	/**
	* Keep the first decision when owner devices race or retry after a lost response.
	* @param id - request selected after comparing the displayed code.
	* @param decision - allow or deny access as the owner.
	* @returns committed decision or unavailable for an expired, cancelled, or collected request.
	*/
	decide(id, decision) {
		this.prune();
		const record = this.records.get(id);
		if (record === void 0) return "unavailable";
		if (record.outcome.status === "pending") record.outcome = { status: decision === "allow" ? "approved" : "denied" };
		return record.outcome.status === "approved" || record.outcome.status === "denied" ? record.outcome.status : "unavailable";
	}
	/**
	* Read or cancel one ticket; only approval can sign a Cookie, once per ticket.
	* A failed signer leaves the approval intact. A lost delivery can be retried with
	* the same secret until expiry, receiving the same Cookie without extending it.
	* @param id - applicant's request identity.
	* @param secret - private ticket credential, never the display code.
	* @param authority - origin of this request, which must match ticket creation.
	* @param cancel - withdraw before approved delivery completes.
	* @param issueCookie - Remote credential issuer for the current request.
	* @returns request state and, only after approval, its retained Cookie.
	*/
	poll(id, secret, authority, cancel, issueCookie) {
		this.prune();
		const record = this.records.get(id);
		if (record === void 0 || record.authority !== authority || !matches(secret, record.secret)) return { status: "expired" };
		if (cancel && record.outcome.status !== "completed" && record.outcome.status !== "denied") record.outcome = { status: "cancelled" };
		if (!cancel && Date.now() < record.nextPollAt) return { status: "slow-down" };
		record.nextPollAt = Date.now() + this.limits.pollIntervalMs;
		if (record.outcome.status === "approved") {
			const cookie = issueCookie();
			if (cookie === void 0) return { status: "unavailable" };
			record.outcome = {
				status: "completed",
				cookie
			};
		}
		return record.outcome;
	}
	/** Remove every private ticket and retained Cookie when the plugin unloads. */
	clear() {
		this.records.clear();
	}
	prune() {
		for (const [id, record] of this.records) if (record.expiresAt <= Date.now()) this.records.delete(id);
	}
	publicValue(record) {
		return {
			id: record.id,
			code: record.code,
			authority: record.authority,
			sourceIp: record.sourceIp,
			expiresInMs: record.expiresAt - Date.now()
		};
	}
};
function matches(actual, expected) {
	const bytes = Buffer.from(actual);
	const target = Buffer.from(expected);
	return bytes.length === target.length && timingSafeEqual(bytes, target);
}
//#endregion
//#region lib/types/pairing-routes.js
/** Anonymous pairing routes admitted by the WebServer's source policy. */
const MAX_BODY_BYTES = 1024;
const ticketInput = z$1.object({
	id: z$1.uuid(),
	secret: z$1.string().regex(/^[A-Za-z0-9_-]{43}$/u)
}).strict();
/**
* Register public POST routes and join in-flight bodies during plugin disposal.
* Bodies above 1KiB receive 413 and close the connection without waiting for the remaining bytes.
* @param ctx - plugin scope carrying the HTTP listener.
* @param requests - this activation's private request pool.
* @param lifetime - plugin lifetime, aborted before retained requests are cleared.
* @param issueCookie - Remote-owned credential issuer, available after initialization.
* @returns disposer that stops and drains requests before withdrawing the routes.
*/
function registerPairingRoutes(ctx, requests, lifetime, issueCookie) {
	const pending = /* @__PURE__ */ new Set();
	return ctx.effect(function* () {
		for (const operation of [
			"request",
			"status",
			"cancel"
		]) yield ctx.webServer.register({
			kind: "exact",
			path: `/pairing/${operation}`,
			auth: "anonymous",
			async handler(request, response) {
				const task = handleRequest(ctx, requests, lifetime.signal, issueCookie, operation, request, response);
				pending.add(task);
				try {
					await task;
				} finally {
					pending.delete(task);
				}
			}
		});
		yield async () => {
			lifetime.abort();
			requests.clear();
			await Promise.allSettled([...pending]);
		};
	});
}
async function handleRequest(ctx, requests, lifetime, issueCookie, operation, request, response) {
	if (lifetime.aborted) {
		send(response, 503, { status: "unavailable" });
		return;
	}
	if (request.method !== "POST") {
		send(response, 405, { status: "invalid" }, { allow: "POST" });
		return;
	}
	const host = request.headers.host;
	const authority = new URL(`${ctx.webServer.protocol}//${host}`).origin;
	if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
		send(response, 400, { status: "invalid" });
		return;
	}
	const disconnected = new AbortController();
	const remoteAddress = request.socket.remoteAddress;
	const onClose = () => {
		disconnected.abort();
	};
	response.on("close", onClose);
	try {
		const body = await readBody(request, AbortSignal.any([lifetime, disconnected.signal]));
		if (response.destroyed) return;
		if (lifetime.aborted || body.status === "unavailable") {
			send(response, 503, { status: "unavailable" });
			return;
		}
		if (body.status === "too-large") {
			send(response, 413, { status: "invalid" }, { connection: "close" });
			request.destroy();
			return;
		}
		if (body.status !== "body") {
			send(response, 400, { status: "invalid" });
			return;
		}
		let value;
		try {
			value = JSON.parse(body.text);
		} catch (_invalidJson) {
			send(response, 400, { status: "invalid" });
			return;
		}
		const input = ticketInput.safeParse(value);
		if (!input.success) {
			send(response, 400, { status: "invalid" });
			return;
		}
		if (operation === "request") {
			const ticket = requests.create(authority, remoteAddress === void 0 ? null : normalizeBindAddress(remoteAddress), {
				id: input.data.id,
				secret: input.data.secret
			});
			if (ticket === void 0) send(response, 429, { status: "busy" });
			else send(response, 200, ticket);
			return;
		}
		const result = requests.poll(input.data.id, input.data.secret, authority, operation === "cancel", () => {
			const cookie = issueCookie(request);
			return cookie !== void 0 && new URL(ctx.webApp.getAdvertisedUrl()).protocol === "https:" && !cookie.includes("; Secure") ? `${cookie}; Secure` : cookie;
		});
		if (result.status === "completed") {
			send(response, 200, { status: "completed" }, { "set-cookie": result.cookie });
			return;
		}
		send(response, result.status === "slow-down" ? 429 : result.status === "unavailable" ? 503 : 200, result);
	} catch (error) {
		ctx.logger.warn("Pairing login could not complete; the applicant can retry the same request", error);
		send(response, 503, { status: "unavailable" });
	} finally {
		response.off("close", onClose);
	}
}
function send(response, status, body, headers = {}) {
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		...headers
	});
	response.end(JSON.stringify(body));
}
function readBody(request, signal) {
	return new Promise((resolve) => {
		const chunks = [];
		let size = 0;
		const finish = (result) => {
			request.off("data", onData);
			request.off("end", onEnd);
			signal.removeEventListener("abort", onAbort);
			if (result.status === "too-large") request.pause();
			else request.resume();
			resolve(result);
		};
		const onData = (chunk) => {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) finish({ status: "too-large" });
			else chunks.push(chunk);
		};
		const onEnd = () => {
			finish({
				status: "body",
				text: Buffer.concat(chunks, size).toString("utf8")
			});
		};
		const onError = () => {
			finish({ status: "invalid" });
		};
		const onAbort = () => {
			finish({ status: "unavailable" });
		};
		const onClose = () => {
			request.off("error", onError);
		};
		request.on("data", onData);
		request.once("end", onEnd);
		request.once("error", onError);
		request.once("close", onClose);
		signal.addEventListener("abort", onAbort, { once: true });
		const declaredLength = request.headers["content-length"];
		if (declaredLength !== void 0 && Number(declaredLength) > MAX_BODY_BYTES) finish({ status: "too-large" });
	});
}
//#endregion
//#region lib/types/anonymous/element.js
/**
* Define the anonymous element from explicitly supplied browser code and public data.
* Serialized into the public script; no runtime dependency may escape its parameters.
* @param mount - instance-owned pairing interaction.
* @param locales - public dictionaries selected by browser language.
* @param labels - public request labels selected by browser language.
* @param css - plugin-owned anonymous-page styles.
* @param recovery - validated public timing and recovery limits.
* @returns the registered element constructor.
*/
function definePairingElement(mount, locales, labels, css, recovery) {
	const styles = Object.fromEntries([
		"pairing",
		"panel",
		"title",
		"hint",
		"message",
		"countdown",
		"code",
		"feedback",
		"button",
		"primary"
	].map((name) => [name, `dsh-device-pairing-${name}`]));
	return ((Element) => {
		customElements.define("dsh-device-pairing", Element);
		return Element;
	})(class extends HTMLElement {
		dispose;
		/** Mount once per connection; reconnection starts without a retained credential. */
		connectedCallback() {
			if (this.dispose !== void 0) return;
			const view = this.ownerDocument.defaultView;
			if (view === null) return;
			const language = view.navigator.language.toLowerCase();
			const t = language.startsWith("zh") ? locales.zh : locales.en;
			const label = labels[language.replace(/-.*/, "")] ?? labels.en;
			this.dispose = mount(this, styles, t, label, {
				request: view.fetch.bind(view),
				navigate(url) {
					view.location.href = url;
				}
			}, recovery);
			const style = this.ownerDocument.createElement("style");
			style.textContent = css;
			this.prepend(style);
		}
		/** Release listeners, timers and requests when the method leaves the document. */
		disconnectedCallback() {
			this.dispose?.();
			this.dispose = void 0;
			this.replaceChildren();
		}
	});
}
//#endregion
//#region lib/types/anonymous/pairing.js
/**
* Mount the anonymous controls with bounded, cancellable recovery and no authenticated Client modules.
* Serialized into the public script: runtime dependencies stay inside this function or its parameters.
* Native Promise chains keep Preview's async-lowering helpers out of the serialized function.
* Creation retries reuse credentials generated before sending; replacement confirms the old request ended.
* Unknown outcomes retain credentials. Expiry requires checking browser authorization before starting again.
* @param method - the device-pairing method rendered by the anonymous page.
* @param styles - anonymous pairing CSS classes.
* @param t - localized interaction copy.
* @param requestLabel - localized initial request action.
* @param browser - fetch and navigation for this document.
* @param recovery - validated Host timing and retry limits.
* @returns disposer aborting requests, timers and document listeners.
*/
function mountPairing(method, styles, t, requestLabel, browser, recovery) {
	const doc = method.ownerDocument;
	const view = doc.defaultView;
	if (view === null) return () => {};
	const base = new URL(".", doc.baseURI);
	const { ticketOf, newCredential, button, current, show, stop, terminal, exchange, pause, read, fail, navigate, tick, execute, startRequest, cancelRequest, suspend, resume } = {
		ticketOf(value, held) {
			if (typeof value !== "object" || value === null) return void 0;
			const id = Reflect.get(value, "id");
			const secret = Reflect.get(value, "secret");
			const code = Reflect.get(value, "code");
			const authority = Reflect.get(value, "authority");
			const sourceIp = Reflect.get(value, "sourceIp");
			const expiresInMs = Reflect.get(value, "expiresInMs");
			const pollIntervalMs = Reflect.get(value, "pollIntervalMs");
			if (id !== held.id || secret !== held.secret || typeof code !== "string" || !/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/u.test(code) || typeof authority !== "string" || authority.length === 0 || sourceIp !== null && typeof sourceIp !== "string" || typeof expiresInMs !== "number" || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0 || typeof pollIntervalMs !== "number" || !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) return void 0;
			return {
				...held,
				code,
				authority,
				sourceIp,
				expiresInMs,
				pollIntervalMs
			};
		},
		newCredential() {
			const bytes = view.crypto.getRandomValues(new Uint8Array(16));
			const uuid = new DataView(bytes.buffer);
			uuid.setUint8(6, uuid.getUint8(6) & 15 | 64);
			uuid.setUint8(8, uuid.getUint8(8) & 63 | 128);
			const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			return {
				id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
				secret: view.btoa(String.fromCharCode(...view.crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
			};
		},
		button(id, text) {
			const element = doc.createElement("button");
			element.id = id;
			element.type = "button";
			element.className = styles.button ?? "";
			element.textContent = text;
			return element;
		},
		current(version) {
			return active && version === generation;
		},
		show(state, text = messages[state]) {
			const elapsed = credential !== void 0 && performance.now() >= deadline;
			panel.hidden = state === "cancelled";
			panel.dataset.state = state;
			message.textContent = text;
			message.setAttribute("role", state === "error" ? "alert" : "status");
			code.hidden = ticket === void 0;
			code.textContent = ticket === void 0 ? "" : `${ticket.code.slice(0, 4)} ${ticket.code.slice(4)}`;
			remaining.hidden = ticket === void 0 || elapsed || state === "error";
			cancel.hidden = credential === void 0 || elapsed || state === "error" || state === "checking";
			cancel.disabled = busy && state !== "creating";
			start.textContent = state === "creating" ? t.pairCreating : state === "cancelled" ? requestLabel : t.pairAgain;
			start.disabled = busy;
		},
		stop() {
			generation++;
			clearTimeout(timer);
			clearTimeout(countdown);
			controller.abort();
			controller = new AbortController();
			busy = false;
		},
		terminal(state) {
			stop();
			credential = void 0;
			ticket = void 0;
			show(state);
		},
		exchange(operation, held, signal) {
			const attempt = new AbortController();
			return new Promise((resolve) => {
				let settled = false;
				const { finish, abort } = {
					finish(reply) {
						if (settled) return;
						settled = true;
						clearTimeout(timeout);
						signal.removeEventListener("abort", abort);
						resolve(reply);
					},
					abort() {
						attempt.abort();
						finish();
					}
				};
				const timeout = setTimeout(abort, recovery.requestTimeoutMs);
				signal.addEventListener("abort", abort, { once: true });
				Promise.resolve().then(() => browser.request(operation === "check" ? base : new URL(`pairing/${operation}`, base), {
					method: operation === "check" ? "HEAD" : "POST",
					credentials: "same-origin",
					cache: "no-store",
					redirect: "error",
					signal: attempt.signal,
					...operation === "check" ? {} : {
						headers: { "content-type": "application/json" },
						body: JSON.stringify(held)
					}
				})).then((response) => {
					if (operation === "check" || response.status !== 200) {
						finish({
							status: response.status,
							value: void 0
						});
						attempt.abort();
						return;
					}
					return response.json().then((value) => {
						finish({
							status: response.status,
							value
						});
					});
				}).catch(() => {
					finish();
				});
			});
		},
		pause(delay, signal) {
			return new Promise((resolve) => {
				const { finish } = { finish() {
					clearTimeout(wait);
					signal.removeEventListener("abort", finish);
					resolve();
				} };
				const wait = setTimeout(finish, delay);
				signal.addEventListener("abort", finish, { once: true });
			});
		},
		read(operation, held, state, signal, failures = 0) {
			return exchange(operation, held, signal).then((reply) => {
				if (signal.aborted) return void 0;
				if (reply !== void 0 && reply.status !== 429 && reply.status < 500) return reply;
				if (failures === recovery.maxRetries) return reply;
				show(state, reply?.status === 429 ? t.pairRateLimited : t.pairRecovering);
				return pause(Math.min(recovery.retryMaxDelayMs, recovery.pollIntervalMs * 2 ** failures), signal).then(() => signal.aborted ? void 0 : read(operation, held, state, signal, failures + 1));
			});
		},
		fail(text, reply) {
			stop();
			show("error", reply?.status === 429 ? t.pairRateLimitError : text);
		},
		navigate() {
			stop();
			credential = void 0;
			ticket = void 0;
			browser.navigate(base.href);
		},
		tick(held) {
			const milliseconds = deadline - performance.now();
			if (milliseconds <= 0) {
				execute(operation === "replace" || operation === "cancel" ? operation : "check", held);
				return;
			}
			const seconds = Math.ceil(milliseconds / 1e3);
			remaining.textContent = t.pairRemaining.replace("{time}", `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
			countdown = setTimeout(() => {
				tick(held);
			}, Math.min(1e3, milliseconds));
		},
		execute(next, held) {
			stop();
			operation = next;
			const version = generation;
			const signal = controller.signal;
			const expiring = next === "check" || performance.now() >= deadline;
			busy = expiring || next !== "status";
			const state = expiring ? "checking" : next === "request" ? "creating" : next === "replace" ? "replacing" : next === "cancel" ? "cancelling" : "waiting";
			show(state);
			return (expiring ? read("check", held, state, signal).then((reply) => {
				if (!current(version)) return;
				if (reply?.status === 200) {
					navigate();
					return;
				}
				if (reply?.status !== 401) fail(t.pairCheckError, reply);
			}) : Promise.resolve()).then(() => {
				if (!current(version)) return;
				if (!expiring) tick(held);
				return (ticket === void 0 ? read("request", held, state, signal).then((reply) => {
					if (!current(version)) return void 0;
					const received = reply?.status === 200 ? ticketOf(reply.value, held) : void 0;
					if (received === void 0) {
						fail(t.pairCreateError, reply);
						return;
					}
					ticket = received;
					deadline = Math.min(deadline, performance.now() + received.expiresInMs);
					clearTimeout(countdown);
					if (!expiring) {
						if (performance.now() >= deadline) {
							execute(next === "request" ? "check" : next, held);
							return;
						}
						tick(held);
					}
					return received;
				}) : Promise.resolve(ticket)).then((received) => {
					if (!current(version) || received === void 0) return;
					if (next === "request" && !expiring) {
						busy = false;
						show("waiting");
						timer = setTimeout(() => {
							execute("status", held);
						}, received.pollIntervalMs);
						return;
					}
					return read(next === "status" && !expiring ? "status" : "cancel", held, state, signal).then((reply) => {
						if (!current(version)) return;
						const status = typeof reply?.value === "object" && reply.value !== null ? Reflect.get(reply.value, "status") : void 0;
						if (reply?.status === 200 && status === "completed") {
							navigate();
							return;
						}
						if (reply?.status === 200 && status === "expired" && !expiring) {
							deadline = performance.now();
							execute(next === "replace" || next === "cancel" ? next : "check", held);
							return;
						}
						if (reply?.status === 200 && (status === "denied" || status === "cancelled" || status === "expired")) {
							terminal(expiring ? next === "cancel" ? "cancelled" : "expired" : status);
							if (next === "replace") startRequest();
							return;
						}
						if (next === "status" && reply?.status === 200 && status === "pending") {
							show("waiting");
							timer = setTimeout(() => {
								execute("status", held);
							}, received.pollIntervalMs);
						} else fail(t.pairError, reply);
					});
				});
			});
		},
		startRequest() {
			if (!active || busy) return;
			if (credential === void 0) {
				credential = newCredential();
				deadline = performance.now() + recovery.requestTtlMs;
				execute("request", credential);
			} else execute("replace", credential);
		},
		cancelRequest() {
			if (active && credential !== void 0 && (!busy || operation === "request")) execute("cancel", credential);
		},
		suspend() {
			active = false;
			stop();
		},
		resume() {
			if (active) return;
			active = true;
			if (credential !== void 0) execute(ticket === void 0 ? "request" : "status", credential);
		}
	};
	const section = doc.createElement("section");
	section.className = styles.pairing ?? "";
	section.setAttribute("aria-labelledby", "auth-pair-title");
	const title = doc.createElement("h2");
	title.id = "auth-pair-title";
	title.className = styles.title ?? "";
	title.textContent = t.pairTitle;
	const start = button("auth-pair-request", requestLabel);
	start.className = `${styles.button ?? ""} ${styles.primary ?? ""}`.trim();
	const panel = doc.createElement("div");
	panel.id = "auth-pair-panel";
	panel.className = styles.panel ?? "";
	panel.hidden = true;
	const hint = doc.createElement("p");
	hint.className = styles.hint ?? "";
	hint.textContent = t.pairHint;
	const message = doc.createElement("p");
	message.className = styles.message ?? "";
	message.setAttribute("role", "status");
	const code = doc.createElement("code");
	code.id = "auth-pair-code";
	code.className = styles.code ?? "";
	code.setAttribute("aria-label", t.pairCode);
	code.hidden = true;
	const remaining = doc.createElement("p");
	remaining.id = "auth-pair-countdown";
	remaining.className = styles.countdown ?? "";
	remaining.setAttribute("role", "timer");
	remaining.setAttribute("aria-live", "off");
	remaining.hidden = true;
	const feedback = doc.createElement("div");
	feedback.className = styles.feedback ?? "";
	const cancel = button("auth-pair-cancel", t.pairCancel);
	cancel.hidden = true;
	feedback.append(message, remaining);
	panel.append(feedback);
	section.append(title, hint, code, start, cancel, panel);
	method.replaceChildren(section);
	let credential;
	let ticket;
	let controller = new AbortController();
	let timer;
	let countdown;
	let deadline = 0;
	let busy = false;
	let active = true;
	let generation = 0;
	let operation = "request";
	const messages = {
		creating: t.pairCreating,
		waiting: t.pairWaiting,
		cancelling: t.pairCancelling,
		replacing: t.pairReplacing,
		checking: t.pairChecking,
		denied: t.pairDenied,
		expired: t.pairExpired,
		cancelled: "",
		error: t.pairError
	};
	start.addEventListener("click", startRequest);
	cancel.addEventListener("click", cancelRequest);
	view.addEventListener("pagehide", suspend);
	view.addEventListener("pageshow", resume);
	return () => {
		suspend();
		credential = void 0;
		ticket = void 0;
		start.removeEventListener("click", startRequest);
		cancel.removeEventListener("click", cancelRequest);
		view.removeEventListener("pagehide", suspend);
		view.removeEventListener("pageshow", resume);
	};
}
/** Public dictionaries embedded in the anonymous script before application startup. */
const pairingLocales = {
	en: {
		pairTitle: "Pair this device",
		pairHint: "After requesting, open Settings → Remote connection on another signed-in device. Match the pairing code and approve to sign in here automatically.",
		pairCreating: "Requesting approval…",
		pairWaiting: "Waiting for approval…",
		pairCancelling: "Cancelling this request…",
		pairReplacing: "Cancelling the previous request before requesting again…",
		pairChecking: "Checking sign-in status…",
		pairRecovering: "Reconnecting automatically…",
		pairRateLimited: "Too many requests. Retrying shortly…",
		pairRateLimitError: "Too many requests. Wait a moment, then request again.",
		pairCheckError: "Could not confirm sign-in. Check your connection, then request again.",
		pairCode: "Pairing code",
		pairRemaining: "Expires in {time}",
		pairDenied: "The request was denied. You can request again.",
		pairExpired: "The request expired. Request again.",
		pairError: "Could not complete pairing. Check your connection, then request again.",
		pairCreateError: "Could not request pairing. Check your connection, then request again.",
		pairCancel: "Cancel request",
		pairAgain: "Request again"
	},
	zh: {
		pairTitle: "配对此设备",
		pairHint: "申请后，在另一台已登录设备的“设置 → 远程连接”核对配对码并批准，此设备将自动登录。",
		pairCreating: "正在申请配对…",
		pairWaiting: "正在等待批准…",
		pairCancelling: "正在取消申请…",
		pairReplacing: "正在取消原申请，随后重新申请…",
		pairChecking: "正在确认登录状态…",
		pairRecovering: "正在自动重新连接…",
		pairRateLimited: "请求过于频繁，稍后自动重试…",
		pairRateLimitError: "请求过于频繁，请稍后重新申请",
		pairCheckError: "无法确认登录状态，请检查网络后重新申请",
		pairCode: "配对码",
		pairRemaining: "剩余时间：{time}",
		pairDenied: "申请已被拒绝，可以重新申请",
		pairExpired: "申请已过期，请重新申请",
		pairError: "无法完成配对，请检查网络后重新申请",
		pairCreateError: "无法申请配对，请检查网络后重新申请",
		pairCancel: "取消申请",
		pairAgain: "重新申请"
	}
};
/** Labels for the anonymous method and its initial request action. */
const pairingMethodLabels = {
	en: "Request to pair",
	zh: "申请配对",
	de: "Kopplung anfordern",
	es: "Solicitar vinculación",
	fr: "Demander l’association",
	ja: "ペアリングを申請",
	pt: "Solicitar pareamento",
	ru: "Запросить сопряжение"
};
//#endregion
//#region lib/types/anonymous/styles.js
/** Plugin-owned styles embedded in the anonymous script, with the same lifetime as its element. */
const pairingStyles = `
dsh-device-pairing {
  display: block;
  min-width: 0;
}

.dsh-device-pairing-pairing {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.5;
}

.dsh-device-pairing-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsh-device-pairing-panel[hidden] {
  display: none;
}

.dsh-device-pairing-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
}

.dsh-device-pairing-hint,
.dsh-device-pairing-message,
.dsh-device-pairing-countdown {
  margin: 0;
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 72%, transparent));
}

.dsh-device-pairing-countdown {
  flex: none;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsh-device-pairing-message {
  min-width: 0;
  overflow-wrap: anywhere;
}

.dsh-device-pairing-message[role='alert'],
.dsh-device-pairing-panel[data-state='denied'] .dsh-device-pairing-message,
.dsh-device-pairing-panel[data-state='expired'] .dsh-device-pairing-message {
  grid-column: 1 / -1;
  padding: 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsh-pairing-banner-color) 40%, transparent);
  border-radius: var(--dsw-radius-lg, 12px);
  color: var(--dsw-alias-label-primary, light-dark(#222, #eee));
  line-height: 20px;
}

.dsh-device-pairing-message[role='alert'] {
  --dsh-pairing-banner-color: var(--dsw-alias-state-error-primary, light-dark(#ec1313, #f25a5a));
  background: color-mix(in srgb, var(--dsh-pairing-banner-color) 10%, transparent);
}

.dsh-device-pairing-panel[data-state='denied'] .dsh-device-pairing-message,
.dsh-device-pairing-panel[data-state='expired'] .dsh-device-pairing-message {
  --dsh-pairing-banner-color: var(--dsw-alias-state-warn-primary, light-dark(#bd720b, #e7a53c));
  background: var(--dsw-alias-state-warn-tertiary, color-mix(in srgb, var(--dsh-pairing-banner-color) 10%, transparent));
}

.dsh-device-pairing-code {
  padding: 8px 0;
  text-align: center;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, monospace);
  font-size: 24px;
  font-weight: 500;
  letter-spacing: 3px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary, light-dark(#222, #eee));
}

.dsh-device-pairing-feedback {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
}

.dsh-device-pairing-countdown {
  grid-column: 2;
}

.dsh-device-pairing-button {
  box-sizing: border-box;
  min-height: 44px;
  padding: 8px 12px;
  font: inherit;
  font-weight: 500;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--dsw-alias-label-primary, light-dark(#222, #eee));
  background: var(--dsw-alias-bg-layer-1, light-dark(#fff, #232324));
  cursor: pointer;
}

.dsh-device-pairing-button:disabled {
  cursor: default;
}

.dsh-device-pairing-button:disabled:not(.dsh-device-pairing-primary) {
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent));
}

.dsh-device-pairing-button:focus-visible {
  outline-style: solid;
  outline-offset: 2px;
}

.dsh-device-pairing-primary {
  font-size: 14px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary-foreground, light-dark(#fff, #222));
  background: var(--dsw-alias-button-primary-fill, light-dark(#222, #eee));
  border: 0;
}

@media (hover: hover) {
  .dsh-device-pairing-button:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, light-dark(#f5f5f5, #303031));
  }

  .dsh-device-pairing-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover, light-dark(#3c3c3d, #d4d4d4));
  }
}
`;
//#endregion
//#region lib/types/anonymous/index.js
/** Generate the public classic script without an independently built browser artifact. */
/**
* Serialize the self-contained browser entry and its public dictionaries and styles.
* @param recovery - validated public timing and recovery limits.
* @returns executable classic JavaScript with no authenticated Client dependencies.
*/
function renderPairingScript(recovery) {
	const data = [
		pairingLocales,
		pairingMethodLabels,
		pairingStyles,
		recovery
	].map((value) => JSON.stringify(value).replaceAll("<", "\\u003c")).join(",");
	return `(${definePairingElement.toString()})(${mountPairing.toString()},${data});`;
}
//#endregion
//#region lib/types/anonymous-assets.js
/**
* Register the generated script in the Remote plugin's lifetime.
* @param ctx - plugin scope containing the HTTP listener.
* @param recovery - validated public timing and recovery limits.
*/
function registerAnonymousPairing(ctx, recovery) {
	const script = renderPairingScript(recovery);
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/pairing/client.js",
		auth: "anonymous",
		handler(request, response) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				response.writeHead(405, { allow: "GET, HEAD" });
				response.end();
				return;
			}
			response.writeHead(200, {
				"content-type": "text/javascript; charset=utf-8",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff"
			});
			response.end(request.method === "HEAD" ? void 0 : script);
		}
	}));
}
//#endregion
//#region lib/types/index.js
/** Remote-owned QR authentication and an independent shortcut to Token login. */
var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) if (kind === "field") initializers.unshift(_);
		else descriptor[key] = _;
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
let RemoteConnection = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _status_decorators;
	let _create_decorators;
	let _loginUrl_decorators;
	let _cancel_decorators;
	let _pairingRequests_decorators;
	let _decidePairing_decorators;
	return class RemoteConnection extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_status_decorators = [Remote];
			_create_decorators = [Remote];
			_loginUrl_decorators = [Remote];
			_cancel_decorators = [Remote];
			_pairingRequests_decorators = [Remote];
			_decidePairing_decorators = [Remote];
			__esDecorate(this, null, _status_decorators, {
				kind: "method",
				name: "status",
				static: false,
				private: false,
				access: {
					has: (obj) => "status" in obj,
					get: (obj) => obj.status
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _create_decorators, {
				kind: "method",
				name: "create",
				static: false,
				private: false,
				access: {
					has: (obj) => "create" in obj,
					get: (obj) => obj.create
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _loginUrl_decorators, {
				kind: "method",
				name: "loginUrl",
				static: false,
				private: false,
				access: {
					has: (obj) => "loginUrl" in obj,
					get: (obj) => obj.loginUrl
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _cancel_decorators, {
				kind: "method",
				name: "cancel",
				static: false,
				private: false,
				access: {
					has: (obj) => "cancel" in obj,
					get: (obj) => obj.cancel
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _pairingRequests_decorators, {
				kind: "method",
				name: "pairingRequests",
				static: false,
				private: false,
				access: {
					has: (obj) => "pairingRequests" in obj,
					get: (obj) => obj.pairingRequests
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _decidePairing_decorators, {
				kind: "method",
				name: "decidePairing",
				static: false,
				private: false,
				access: {
					has: (obj) => "decidePairing" in obj,
					get: (obj) => obj.decidePairing
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		config = __runInitializers(this, _instanceExtraInitializers);
		static inject = [
			"connection",
			"connection.authentication",
			"credentials",
			"webServer",
			"webApp"
		];
		static Config = z.object({
			cookieMaxAgeDays: z.natural().min(1).default(30),
			ticketLifetimeMs: z.natural().min(1).max(2147483647).default(12e4),
			pollIntervalMs: z.natural().min(100).max(2147483647).default(1e3),
			pairing: z.object({
				requestTtlMs: z.natural().min(1).max(2147483647).default(3e5),
				maxRequests: z.natural().min(1).default(32),
				requestIntervalMs: z.natural().min(1).default(1e3),
				pollIntervalMs: z.natural().min(1).max(2147483647).default(2e3),
				requestTimeoutMs: z.natural().min(1).max(2147483647).default(1e4),
				maxRetries: z.natural().default(3),
				retryMaxDelayMs: z.natural().min(1).max(2147483647).default(1e4)
			})
		});
		tickets = new LoginTickets();
		pairing;
		owner;
		lifetime = new AbortController();
		pending = /* @__PURE__ */ new Set();
		requests = /* @__PURE__ */ new Set();
		disposed = false;
		/**
		* Register anonymous login routes independently of the authenticated application page.
		* @param ctx - Host containing browser authentication, anonymous pages, and the advertised URL.
		* @param config - validated deployment limits; pairing lifetime must exceed its polling interval.
		*/
		constructor(ctx, config) {
			super(ctx, "remoteConnection");
			this.config = config;
			if (config.pairing.requestTtlMs <= config.pairing.pollIntervalMs) throw new HarnessError("remote-connection: pairing.requestTtlMs must exceed pairing.pollIntervalMs", "REMOTE_PAIRING_INVALID_CONFIG");
			if (config.pairing.retryMaxDelayMs < config.pairing.pollIntervalMs) throw new HarnessError("remote-connection: pairing.retryMaxDelayMs must be at least pairing.pollIntervalMs", "REMOTE_PAIRING_INVALID_CONFIG");
			this.pairing = new PairingRequests(config.pairing);
			this.owner = ctx;
		}
		/** Prepare durable Remote credentials before publishing anonymous routes. */
		async [Service.init]() {
			const ctx = this.owner;
			const auth = await RemoteBrowserAuth.create(ctx.credentials, this.config.cookieMaxAgeDays);
			if (this.stopped) return;
			const peer = ctx.connection.createPeer({ principal: { kind: "owner" } });
			ctx.effect(function* () {
				yield ctx.connection.authentication.register({ authenticate: (request) => !this.stopped && auth.isAuthenticated(request, ctx.webServer.protocol === "https:") ? peer : void 0 });
				yield ctx.on("webserver/request", async (request, response, next) => {
					/* v8 ignore next -- node:http always supplies the incoming request URL. */
					const url = new URL(request.url ?? "/", "http://dsh.invalid");
					if (request.method !== "POST" || url.pathname !== "/" || !isQrLogin(url) || this.stopped) {
						await next();
						return;
					}
					const disconnected = new AbortController();
					const signal = AbortSignal.any([disconnected.signal, this.lifetime.signal]);
					const onClose = () => {
						disconnected.abort();
					};
					response.once("close", onClose);
					try {
						const admission = ctx.bail(ctx.webServer, "webserver/authorize", {
							headers: request.headers,
							method: request.method,
							url,
							transport: "http",
							signal,
							socket: request.socket
						}, "anonymous");
						if (signal.aborted || request.socket.destroyed || response.destroyed) return;
						if (admission === void 0 || admission.kind === "deny") {
							response.writeHead(admission?.status ?? 503, { "cache-control": "no-store" });
							response.end();
							return;
						}
						this.requests.add(request);
						const task = handleLogin({
							root: ctx.webApp.getAdvertisedUrl(),
							available: this.deployment().availability === "available",
							consume: (token) => !this.stopped && this.tickets.consume(token),
							issueCookie: (facts) => auth.createSessionCookie(facts, ctx.webServer.protocol === "https:"),
							signal
						}, request, response);
						this.pending.add(task);
						try {
							await task;
						} finally {
							this.pending.delete(task);
							this.requests.delete(request);
						}
					} finally {
						response.off("close", onClose);
					}
				});
				registerAnonymousPairing(ctx, this.config.pairing);
				yield registerPairingRoutes(ctx, this.pairing, this.lifetime, (request) => auth.createSessionCookie(request, ctx.webServer.protocol === "https:"));
				yield ctx.webServer.register({
					kind: "exact",
					path: "/",
					auth: "anonymous",
					resource: async (request, admitted) => {
						const task = this.readRoot(request, admitted);
						this.pending.add(task);
						try {
							return await task;
						} finally {
							this.pending.delete(task);
						}
					}
				});
				yield ctx.effect(() => async () => {
					this.disposed = true;
					this.lifetime.abort();
					this.tickets.dispose();
					for (const request of this.requests) request.destroy();
					await Promise.allSettled([...this.pending]);
				}, "remote-connection: active requests");
			}.bind(this));
		}
		get stopped() {
			return this.disposed || this.owner.fiber.uid === null || this.owner.fiber.state === 5;
		}
		async readRoot(request, admitted) {
			const signal = AbortSignal.any([request.signal, this.lifetime.signal]);
			signal.throwIfAborted();
			const admission = admitted === void 0 ? this.owner.connection.authentication.authenticate({
				headers: request.headers,
				method: request.method,
				url: request.url,
				signal
			}) : { peer: admitted };
			const qrLogin = isQrLogin(new URL(request.url));
			if ("rejection" in admission || qrLogin) {
				const headers = {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"x-content-type-options": "nosniff",
					"content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'"
				};
				if ("rejection" in admission && admission.rejection !== 401) return new Response("authentication unavailable", {
					status: admission.rejection,
					headers
				});
				const html = renderAuthenticationPage({
					tokenLoginEnabled: this.tokenLoginUrl(this.owner.webApp.getAdvertisedUrl()) !== void 0,
					pairingEnabled: true
				});
				return new Response(request.method === "HEAD" ? null : html, {
					status: qrLogin ? 200 : 401,
					headers
				});
			}
			return this.owner.webServer.readResource(new Request(new URL("index.html", request.url), {
				method: request.method,
				headers: request.headers,
				signal
			}), admission.peer);
		}
		tokenLoginUrl(baseUrl) {
			const entries = [];
			this.owner.emit(this.owner.webServer, "webserver/entry-url", baseUrl, entries);
			const root = new URL(baseUrl);
			return entries.find((candidate) => {
				const url = new URL(candidate.url);
				return url.origin === root.origin && url.pathname === root.pathname && url.searchParams.getAll("token").length === 1 && Boolean(url.searchParams.get("token"));
			})?.url;
		}
		/**
		* Read prerequisites and the state of one invitation without disclosing its credential.
		* @param id - invitation to inspect, or null to inspect only deployment prerequisites.
		* @returns deployment availability and invitation state, with the polling interval.
		*/
		status(id) {
			this.requireOwner();
			return {
				...this.deployment(),
				ticket: this.tickets.state(id),
				pollIntervalMs: this.config.pollIntervalMs
			};
		}
		/**
		* Authorize a new browser by generating a one-use login invitation; replaces any older invitation.
		* @returns the invitation credential and its fixed expiry.
		*/
		create() {
			this.requireOwner();
			return this.tickets.create(this.loginBaseUrl("qr"), this.config.ticketLifetimeMs);
		}
		/**
		* Read the advertised URL carrying the process launch token; QR invitations are unchanged.
		* @returns owner-only login URL, reusable until the Host process restarts; never persist or log it.
		*/
		loginUrl() {
			this.requireOwner();
			const url = this.tokenLoginUrl(this.loginBaseUrl("token"));
			if (url === void 0) throw new RemoteError("remote-connection/token-unavailable", "Token login is not enabled for this Host.", {});
			return url;
		}
		/**
		* Cancel an unused invitation; this never revokes a browser session already issued.
		* @param id - invitation being cancelled; an older ID cannot cancel a replacement.
		* @returns the invitation's final state, including used when a redemption won the race.
		*/
		cancel(id) {
			this.requireOwner();
			this.tickets.cancel(id);
			return this.tickets.state(id);
		}
		/**
		* Read pending requests without the credentials used to collect their sessions.
		* @param signal - current Remote call's cancellation.
		* @returns pending codes and the deployment's refresh interval.
		*/
		pairingRequests(signal) {
			signal.throwIfAborted();
			this.requireOwner();
			return {
				requests: this.pairing.list(),
				pollIntervalMs: this.config.pairing.pollIntervalMs
			};
		}
		/**
		* Approve or deny one displayed code; the first decision is retained across retries.
		* @param id - request selected after comparing its code with the applicant's screen.
		* @param decision - allow or deny full owner access for the requesting browser.
		* @param signal - current Remote call's cancellation before the decision commits.
		* @returns committed decision, or unavailable after cancellation, expiry, or collection.
		*/
		decidePairing(id, decision, signal) {
			signal.throwIfAborted();
			this.requireOwner();
			return this.pairing.decide(id, decision);
		}
		requireOwner() {
			if (this.ctx.invocation?.peer.principal.kind !== "owner") throw new RemoteError("remote-connection/owner-required", "Only an authenticated owner can authorize browser access.", {});
			if (this.stopped) throw new RemoteError("remote-connection/disposed", "Remote login is no longer available.", {});
		}
		loginBaseUrl(method) {
			const deployment = this.deployment();
			if (deployment.availability !== "available" && (method === "qr" || !deployment.loginUrlAllowed)) throw new RemoteError("remote-connection/unavailable", "Configure a reachable, trusted URL before signing in remotely.", { reason: deployment.availability });
			return deployment.url;
		}
		deployment() {
			const url = this.ctx.webApp.getAdvertisedUrl();
			const root = new URL(url);
			const hostname = root.hostname;
			if (hostname.endsWith(".localhost") || hostname === "[::]" || hostname === "0.0.0.0") return {
				url,
				availability: "unreachable-host",
				loginUrlAllowed: false
			};
			const loginUrlAllowed = this.owner.bail(this.owner.webServer, "webserver/authorize", {
				headers: {
					host: root.host,
					origin: root.origin
				},
				method: "GET",
				url: root,
				transport: "http"
			}, "anonymous")?.kind === "allow";
			if (hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.") && isIPv4(hostname)) return {
				url,
				availability: "unreachable-host",
				loginUrlAllowed
			};
			return {
				url,
				availability: loginUrlAllowed ? "available" : "untrusted-host",
				loginUrlAllowed
			};
		}
	};
})();
//#endregion
export { RemoteConnection as default };
