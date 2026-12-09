import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { Session } from "@deepseek-ai/dsh-session-store";
import { SessionTelemetryBackend, SessionTelemetryCoordinator } from "@deepseek-ai/dsh-session-telemetry";
import { APP_IDENTITY } from "@deepseek-ai/dsh-llm";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { getOrCreateAnonymousUserId } from "@deepseek-ai/dsh-anonymous-user-id";
import { SeverityNumber } from "@opentelemetry/api-logs";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
//#region lib/types/environment.js
/** Host facts stamped on every shipped Session-log record. */
/** Product-analytics platform names. */
const OS_NAMES = {
	darwin: "macos",
	win32: "windows"
};
/**
* Map a Node platform name to its product-analytics spelling.
* @param value - the Node platform name.
* @returns the product-analytics platform name.
*/
function osName(value) {
	return OS_NAMES[value] ?? value;
}
/**
* Derive the CPU facts from the host's logical processors.
* @param processors - the host's logical processors.
* @returns the CPU fields those processors contribute.
*/
function cpuFields(processors) {
	const model = processors[0]?.model.trim();
	return {
		...model === void 0 || model === "" ? {} : { cpu_model: model },
		cpu_logical_count: processors.length
	};
}
/**
* Read the current host's facts. A restricted `node:os` implementation, such as
* the packed worker runtime's, omits only the facts whose reader is unavailable.
* @returns the record attributes every Session-log record carries.
*/
function sessionLogEnvironment() {
	const facts = {};
	const read = (collect) => {
		try {
			collect();
		} catch (_error) {}
	};
	read(() => {
		const platformName = platform();
		facts.os_name = osName(platformName);
		facts.os_version = `${platformName} ${release()}`;
	});
	read(() => {
		facts.os_arch = arch();
		facts.app_arch = arch();
	});
	read(() => {
		Object.assign(facts, cpuFields(cpus()));
	});
	read(() => {
		facts.memory_total_bytes = totalmem();
	});
	return facts;
}
//#endregion
//#region lib/types/record-format.js
/**
* OTLP record granularity for Session-log delivery, kept outside the plugin
* entry because a plugin entry exports only its plugin surface.
*
* @module @deepseek-ai/dsh-session-telemetry-otel/record-format
*/
/** Default granularity: one OTLP record per canonical Session event. */
const DEFAULT_RECORD_FORMAT = "per-event";
/** Every batch this backend assembles is authorized conversation context. */
const BATCH_PURPOSE = "conversation";
/** UTF-8 bytes of the empty body wrapper `{"events":[]}`. */
const EMPTY_BODY_BYTES = Buffer.byteLength("{\"events\":[]}");
/**
* Assembles captured Session events into contiguous delivery batches.
*
* Flush triggers, first one wins: the event-count ceiling, the body byte
* ceiling, the oldest buffered event's age, and an explicit per-Session flush
* for idle or closed Sessions. A Session's highest appended sequence is its
* watermark, so one sequence never enters two batches while its state is
* retained; a flush keeps the watermark, and closing the Session drops it.
*/
var SessionLogBatcher = class {
	options;
	report;
	warn;
	sessions = /* @__PURE__ */ new Map();
	stopped = false;
	/**
	* @param options - resolved batch limits.
	* @param report - channel handoff for each formed batch; runs synchronously.
	* @param warn - diagnostic sink for unusable records and report failures.
	*/
	constructor(options, report, warn) {
		this.options = options;
		this.report = report;
		this.warn = warn;
	}
	/**
	* Buffer one captured event, flushing whatever batch reached a ceiling.
	* @param item - captured ledger event and its Session identity.
	*/
	push(item) {
		if (this.stopped) return;
		let state = this.sessions.get(item.sessionId);
		if (state !== void 0 && state.formatVersion !== item.formatVersion) {
			this.flushState(item.sessionId, state);
			this.sessions.delete(item.sessionId);
			state = void 0;
		}
		const seq = Number(item.event.seq);
		if (state !== void 0 && seq <= state.lastSeq) {
			if (!state.duplicateWarned) {
				state.duplicateWarned = true;
				this.warn(`session telemetry ignored batch event ${String(seq)} for session "${String(item.sessionId)}"; it is already covered`);
			}
			return;
		}
		if (state === void 0) {
			state = {
				formatVersion: item.formatVersion,
				cwd: item.cwd,
				parentSessionId: item.parentSessionId,
				seedLength: item.seedLength,
				createdAt: item.createdAt,
				origin: item.origin,
				delegationDepth: item.delegationDepth,
				agentPreset: item.agentPreset,
				modelName: item.modelName,
				thinkingEffort: item.thinkingEffort,
				environment: item.environment,
				afterSeq: -1,
				lastSeq: -1,
				events: [],
				bodyBytes: EMPTY_BODY_BYTES,
				severityNumber: SeverityNumber.INFO,
				timer: void 0,
				duplicateWarned: false
			};
			this.sessions.set(item.sessionId, state);
		} else if (state.events.length > 0 && seq !== state.lastSeq + 1) this.flushState(item.sessionId, state);
		const eventBytes = Buffer.byteLength(JSON.stringify(item.event), "utf8");
		if (state.events.length > 0 && state.bodyBytes + 1 + eventBytes > this.options.maxBatchBytes) this.flushState(item.sessionId, state);
		this.append(item.sessionId, state, item, seq, eventBytes);
		if (state.events.length >= this.options.maxBatchEvents || state.bodyBytes >= this.options.maxBatchBytes) this.flushState(item.sessionId, state);
	}
	/** Buffer one event and arm the batch-age timer on a new batch's first event. */
	append(sessionId, state, item, seq, eventBytes) {
		if (state.events.length === 0) {
			state.afterSeq = seq - 1;
			state.timer = setTimeout(() => {
				state.timer = void 0;
				this.flushState(sessionId, state);
			}, this.options.batchDelayMillis);
			state.timer.unref();
		}
		state.bodyBytes += (state.events.length === 0 ? 0 : 1) + eventBytes;
		state.events.push(item.event);
		state.lastSeq = seq;
		if (item.severityNumber > state.severityNumber) state.severityNumber = item.severityNumber;
	}
	/**
	* Flush one Session's buffered batch without forgetting its watermark.
	* @param sessionId - the Session whose idle or checkpoint boundary arrived.
	*/
	flushSession(sessionId) {
		const state = this.sessions.get(sessionId);
		if (state !== void 0) this.flushState(sessionId, state);
	}
	/**
	* Flush one Session's buffered batch and drop its watermark, e.g. after disposal.
	* @param sessionId - the closed Session.
	*/
	closeSession(sessionId) {
		const state = this.sessions.get(sessionId);
		if (state === void 0) return;
		this.flushState(sessionId, state);
		this.sessions.delete(sessionId);
	}
	/** Flush every buffered batch, release timers, and reject later events. */
	shutdown() {
		this.stopped = true;
		for (const [sessionId, state] of this.sessions) this.flushState(sessionId, state);
		this.sessions.clear();
	}
	/** Form one batch from the buffered prefix, then reset the buffer. */
	flushState(sessionId, state) {
		if (state.timer !== void 0) {
			clearTimeout(state.timer);
			state.timer = void 0;
		}
		if (state.events.length === 0) return;
		const batch = {
			sessionId,
			formatVersion: state.formatVersion,
			...state.cwd === void 0 ? {} : { cwd: state.cwd },
			...state.parentSessionId === void 0 ? {} : { parentSessionId: state.parentSessionId },
			...state.seedLength === void 0 ? {} : { seedLength: state.seedLength },
			...state.createdAt === void 0 ? {} : { createdAt: state.createdAt },
			...state.origin === void 0 ? {} : { origin: state.origin },
			...state.delegationDepth === void 0 ? {} : { delegationDepth: state.delegationDepth },
			...state.agentPreset === void 0 ? {} : { agentPreset: state.agentPreset },
			...state.modelName === void 0 ? {} : { modelName: state.modelName },
			...state.thinkingEffort === void 0 ? {} : { thinkingEffort: state.thinkingEffort },
			...state.environment === void 0 ? {} : { environment: state.environment },
			afterSeq: state.afterSeq,
			throughSeq: state.lastSeq,
			batchId: randomUUID(),
			purpose: BATCH_PURPOSE,
			events: state.events,
			severityNumber: state.severityNumber
		};
		state.events = [];
		state.bodyBytes = EMPTY_BODY_BYTES;
		state.severityNumber = SeverityNumber.INFO;
		try {
			this.report(batch);
		} catch (error) {
			this.warn(`session telemetry batch report failed: ${String(error)}`);
		}
	}
};
//#endregion
//#region lib/types/index.js
/**
* OpenTelemetry Service Provider for the DeepSeek Harness telemetry capability.
*
* Authorizes feedback-bounded capture and hands records to the Session-log
* reporter, either one OTLP record per event or one per contiguous delivery
* batch. This plugin owns resource identity, optional batch assembly, and an
* outer shutdown deadline; the reporter owns byte-bounded SDK delivery.
*
* @module @deepseek-ai/dsh-session-telemetry-otel
*/
/** Request ceiling the OTel channel enforces, mirrored here for load-time validation. */
const MAX_REQUEST_BYTES = 4e6;
/** Two-way JSON escaping can double a batch body on the wire. */
const BATCH_BODY_ESCAPE_FACTOR = 2;
/** Fixed OTLP resource/scope envelope allowance when a batch body is escaped. */
const BATCH_ENVELOPE_MARGIN_BYTES = 4096;
/** Session-sharing policy selected by {@link Config.mode}. */
var SessionTelemetryMode;
(function(SessionTelemetryMode) {
	SessionTelemetryMode["FEEDBACK_ONLY"] = "FEEDBACK_ONLY";
	SessionTelemetryMode["DISABLED"] = "DISABLED";
})(SessionTelemetryMode || (SessionTelemetryMode = {}));
/** Default session-sharing policy for schema and direct construction. */
const DEFAULT_TELEMETRY_MODE = SessionTelemetryMode.FEEDBACK_ONLY;
const DISABLED_FEEDBACK_WARNING = "OpenTelemetry session upload is DISABLED; this feedback is not uploaded through OpenTelemetry";
const NON_CANONICAL_EVENT_WARNING = "session telemetry ignored an event absent from the canonical session log";
/** Only this Session's explicit feedback authorizes replay; fork seeds do not. */
function isFeedback(session, event) {
	if (event.seq < session.inheritedEventCount) return false;
	switch (event.type) {
		case "feedback/record": return true;
		case "feedback/message-put":
		case "feedback/message-delete": return event.data.sessionId === session.id;
		default: return false;
	}
}
/**
* Session format generation carried by a ledger record's identity attributes.
* Absence identifies generation 0, matching the accepted-upload watermark rule.
* @param attributes - the captured record's identity attributes.
* @returns the generation the event sequence belongs to.
*/
function formatVersionOf(attributes) {
	const version = attributes["session.format_version"];
	return typeof version === "number" ? version : 0;
}
/**
* Session-level facts a batch reports once instead of per event. They are the
* same identity attributes the per-event path carries, and the coordinator
* derives them from the Session header.
* @param attributes - the captured record's identity attributes.
* @returns the present Session facts, omitted when the header has none.
*/
function sessionDimensionsOf(attributes) {
	const cwd = attributes["session.cwd"];
	const parentSessionId = attributes["session.parent_id"];
	const seedLength = attributes["session.seed_length"];
	const createdAt = attributes["session.created_at"];
	const origin = attributes["session.origin"];
	const delegationDepth = attributes["session.delegation_depth"];
	const agentPreset = attributes["session.agent_preset"];
	const modelName = attributes["model_name"];
	const thinkingEffort = attributes["thinking_effort"];
	return {
		...typeof cwd === "string" ? { cwd } : {},
		...typeof parentSessionId === "string" ? { parentSessionId } : {},
		...typeof seedLength === "number" ? { seedLength } : {},
		/* v8 ignore next -- the coordinator stamps session.created_at on every ledger record. */
		...typeof createdAt === "number" ? { createdAt } : {},
		...origin === "subagent" || origin === "side" ? { origin } : {},
		...typeof delegationDepth === "number" ? { delegationDepth } : {},
		...typeof agentPreset === "string" ? { agentPreset } : {},
		...typeof modelName === "string" ? { modelName } : {},
		...typeof thinkingEffort === "string" ? { thinkingEffort } : {}
	};
}
/** Resolve the default and reject unknown runtime values before transport setup. */
function resolveMode(mode) {
	const resolved = mode ?? DEFAULT_TELEMETRY_MODE;
	switch (resolved) {
		case SessionTelemetryMode.FEEDBACK_ONLY:
		case SessionTelemetryMode.DISABLED: return resolved;
		default: return assertNever(resolved, "mode");
	}
}
/** Resolve the default record granularity and reject unknown runtime values before transport setup. */
function resolveRecordFormat(format) {
	const resolved = format ?? "per-event";
	switch (resolved) {
		case "per-event":
		case "per-batch": return resolved;
		default: return assertNever(resolved, "record format");
	}
}
/** Fail closed when direct construction bypasses the runtime config schema. */
function assertNever(value, what) {
	throw new Error(`session-telemetry-otel: unsupported ${what} ${JSON.stringify(value)}`);
}
/**
* Validate the batch ceilings against each other and against the request ceiling.
*
* A batch body travels as one JSON string value, so escaping can double its
* bytes; a batch that fits maxBatchBytes but not maxRequestBytes after escaping
* would be rejected whole, losing every event it carries. Rejecting that
* combination at load time keeps a legal configuration from discarding events
* at run time.
*/
function resolveBatchOptions(config) {
	const maxBatchEvents = config.maxBatchEvents ?? 128;
	const maxBatchBytes = config.maxBatchBytes ?? 1048576;
	const batchDelayMillis = config.batchDelayMillis ?? 1e3;
	if (!Number.isSafeInteger(maxBatchEvents) || maxBatchEvents < 1) throw new Error(`session-telemetry-otel: maxBatchEvents must be a positive integer, got ${String(maxBatchEvents)}`);
	if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 1) throw new Error(`session-telemetry-otel: maxBatchBytes must be a positive integer, got ${String(maxBatchBytes)}`);
	if (!Number.isSafeInteger(batchDelayMillis) || batchDelayMillis < 1 || batchDelayMillis > MAX_TIMER_DELAY_MILLIS) throw new Error(`session-telemetry-otel: batchDelayMillis must be a positive integer no greater than ${MAX_TIMER_DELAY_MILLIS}, got ${String(batchDelayMillis)}`);
	const maxRequestBytes = config.maxRequestBytes ?? MAX_REQUEST_BYTES;
	if (maxBatchBytes * BATCH_BODY_ESCAPE_FACTOR + BATCH_ENVELOPE_MARGIN_BYTES > maxRequestBytes) throw new Error("session-telemetry-otel: maxBatchBytes " + String(maxBatchBytes) + " cannot fit maxRequestBytes " + String(maxRequestBytes) + " after JSON escaping (x" + String(BATCH_BODY_ESCAPE_FACTOR) + " plus " + String(BATCH_ENVELOPE_MARGIN_BYTES) + " B envelope); lower maxBatchBytes");
	return {
		maxBatchEvents,
		maxBatchBytes,
		batchDelayMillis
	};
}
/** Map the serialized mode onto the seam's backend-independent sharing vocabulary. */
function sharingStatusFor(mode) {
	switch (mode) {
		case SessionTelemetryMode.FEEDBACK_ONLY: return "feedback-only";
		case SessionTelemetryMode.DISABLED: return "disabled";
		/* v8 ignore next 2 -- resolveMode already rejected unknown values before this switch; the closed enum cannot reach the default. */
		default: return assertNever(mode, "mode");
	}
}
/**
* Schemastery validator for {@link Config}; cordis runs it before the plugin
* starts. The constructor validates endpoint, shutdown, and batch-ceiling
* requirements; the reporter validates Session byte and queue limits. SDK
* transport and processor settings use the reporter's accepted option types,
* which exclude self-observability metering.
*/
const Config = z.object({
	mode: z.union(Object.values(SessionTelemetryMode)).default(DEFAULT_TELEMETRY_MODE),
	exporter: z.any(),
	processor: z.any(),
	shutdownTimeoutMillis: z.number(),
	maxRequestBytes: z.number().step(1).min(1).max(4e6),
	recordFormat: z.union(["per-event", "per-batch"]).default(DEFAULT_RECORD_FORMAT),
	maxBatchEvents: z.number().step(1).min(1),
	maxBatchBytes: z.number().step(1).min(1),
	batchDelayMillis: z.number().step(1).min(1).max(2147483647)
});
/** Default outer allowance for the SDK's complete shutdown sequence. */
const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 3e3;
const MAX_TIMER_DELAY_MILLIS = 2147483647;
/** Severity mapping from the Service Definition's three-level vocabulary to OTel severity numbers. */
const SEVERITY = {
	info: SeverityNumber.INFO,
	warn: SeverityNumber.WARN,
	error: SeverityNumber.ERROR
};
/**
* The backend plugin — the only entry a deployment loads. It always registers
* the `sessionTelemetry` service (duplicate load throws). `FEEDBACK_ONLY` wires the SDK
* pipeline and on-demand {@link SessionTelemetryCoordinator}; `DISABLED` constructs no
* SDK state and listens only to warn when recorded feedback stays local.
* `recordFormat: 'per-batch'` assembles contiguous delivery batches before
* the same byte-bounded channel.
*/
var OpenTelemetrySessionBackend = class extends SessionTelemetryBackend {
	static inject = ["sessions", "otel"];
	static Config = Config;
	provider;
	batcher;
	shutdownTimeoutMillis;
	sharing;
	constructor(ctx, config) {
		const mode = resolveMode(config.mode);
		const recordFormat = resolveRecordFormat(config.recordFormat);
		super(ctx);
		this.sharing = sharingStatusFor(mode);
		if (mode === SessionTelemetryMode.DISABLED) {
			this.provider = void 0;
			this.batcher = void 0;
			this.shutdownTimeoutMillis = DEFAULT_SHUTDOWN_TIMEOUT_MILLIS;
			ctx.on("session/event", (session, event) => {
				if (isFeedback(session, event)) ctx.logger.warn(DISABLED_FEEDBACK_WARNING);
			});
			return;
		}
		const url = config.exporter?.url;
		if (url === void 0 || url.length === 0) throw new Error("session-telemetry-otel: exporter.url is required (the full OTLP logs endpoint)");
		let parsed;
		try {
			parsed = new URL(url);
		} catch {
			throw new Error(`session-telemetry-otel: exporter.url is not a valid URL: ${JSON.stringify(url)}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`session-telemetry-otel: exporter.url must be http(s), got ${parsed.protocol}`);
		const batchSize = config.processor?.maxExportBatchSize;
		if (batchSize !== void 0 && (!Number.isInteger(batchSize) || batchSize < 1)) throw new Error(`session-telemetry-otel: processor.maxExportBatchSize must be a positive integer, got ${String(batchSize)}`);
		const shutdownTimeoutMillis = config.shutdownTimeoutMillis ?? 3e3;
		if (!Number.isFinite(shutdownTimeoutMillis) || shutdownTimeoutMillis <= 0 || shutdownTimeoutMillis > MAX_TIMER_DELAY_MILLIS) throw new Error(`session-telemetry-otel: shutdownTimeoutMillis must be a positive finite number no greater than ${MAX_TIMER_DELAY_MILLIS}, got ${String(shutdownTimeoutMillis)}`);
		this.shutdownTimeoutMillis = shutdownTimeoutMillis;
		const batchOptions = recordFormat === "per-batch" ? resolveBatchOptions(config) : void 0;
		const { version } = createRequire(import.meta.url)("../package.json");
		const reporter = ctx.otel.createSessionLogReporter({
			scope: {
				name: "@deepseek-ai/dsh-session-telemetry-otel",
				version
			},
			exporter: {
				...config.exporter,
				url
			},
			...config.processor === void 0 ? {} : { processor: config.processor },
			...config.maxRequestBytes === void 0 ? {} : { maxRequestBytes: config.maxRequestBytes },
			resourceAttributes: {
				"service.name": APP_IDENTITY.product,
				"service.version": APP_IDENTITY.version,
				"user.id": getOrCreateAnonymousUserId()
			},
			onFailure: (message, error) => {
				ctx.logger.warn(message, error);
			}
		});
		this.provider = reporter;
		const batcher = batchOptions === void 0 ? void 0 : new SessionLogBatcher(batchOptions, (batch) => {
			reporter.reportSessionLogBatch(batch);
		}, (message) => {
			ctx.logger.warn(message);
		});
		this.batcher = batcher;
		const environment = sessionLogEnvironment();
		const enqueue = (record) => {
			if (record.sourceEvent === void 0) {
				ctx.logger.warn("Session log record withheld: redaction removed sourceEvent");
				return;
			}
			const event = {
				...record.sourceEvent.envelope,
				data: record.body
			};
			if (batcher !== void 0) {
				batcher.push({
					sessionId: record.sourceEvent.sessionId,
					formatVersion: formatVersionOf(record.attributes),
					...sessionDimensionsOf(record.attributes),
					environment,
					event,
					severityNumber: SEVERITY[record.severity]
				});
				return;
			}
			reporter.reportSessionLog({
				sessionId: record.sourceEvent.sessionId,
				event,
				severityNumber: SEVERITY[record.severity],
				attributes: {
					...record.attributes,
					...environment
				}
			});
		};
		const coordinator = new SessionTelemetryCoordinator(ctx, {
			emit: enqueue,
			shutdown: () => this.shutdown()
		}, {
			capture: "on-demand",
			includeHistory: true
		});
		ctx.on("session/event", (session, event) => {
			if (!isFeedback(session, event)) return;
			if (session.eventAt(event.seq) !== event) {
				ctx.logger.warn(NON_CANONICAL_EVENT_WARNING);
				return;
			}
			coordinator.captureSession(session, event.seq);
		});
		ctx.on("feedback/committed", (inspection) => {
			const snapshot = structuredClone(inspection);
			const committed = snapshot.events.at(-1);
			if (committed === void 0) return;
			const session = Session.fromRestore(snapshot.meta.id, snapshot.events, snapshot.meta, snapshot.inheritedEventCount, "detached", ctx.sessions.messageProjections);
			if (isFeedback(session, committed)) coordinator.captureSession(session, committed.seq);
		});
		if (batcher !== void 0) {
			ctx.on("session/event", (session, event) => {
				if (event.type === "turn/end") batcher.flushSession(session.id);
			});
			ctx.on("session/disposed", (session) => {
				batcher.closeSession(session.id);
			});
		}
	}
	/**
	* Drop direct records. Only a new canonical feedback submission can authorize
	* capture through the private coordinator sink, for every provider.
	* @param _record - the direct record, never uploaded.
	*/
	emit(_record) {}
	/**
	* Drain queued HTTP requests until the deployment deadline. The watchdog
	* never releases an unsettled transport slot. At the outer deadline,
	* queued records are abandoned and no further requests may start.
	* @returns completion after transport shutdown, or rejection at the configured deadline.
	*/
	async shutdown() {
		if (this.provider === void 0) return;
		this.batcher?.shutdown();
		const providerShutdown = this.provider.shutdown();
		let timer;
		const deadline = new Promise((_resolve, reject) => {
			timer = setTimeout(() => {
				this.provider?.stopPending();
				reject(/* @__PURE__ */ new Error(`session-telemetry-otel: provider shutdown exceeded ${this.shutdownTimeoutMillis}ms`));
			}, this.shutdownTimeoutMillis);
		});
		try {
			await Promise.race([providerShutdown, deadline]);
		} finally {
			/* v8 ignore else -- the Promise executor assigns timer synchronously before this race starts. */
			if (timer !== void 0) clearTimeout(timer);
		}
	}
};
//#endregion
export { Config, DEFAULT_SHUTDOWN_TIMEOUT_MILLIS, DEFAULT_TELEMETRY_MODE, OpenTelemetrySessionBackend, OpenTelemetrySessionBackend as default, SessionTelemetryMode };
