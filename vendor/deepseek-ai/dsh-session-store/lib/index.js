import { Service } from "@deepseek-ai/cordis";
import { brandString } from "@deepseek-ai/dsh-brand";
import { assertNever, deepFreeze, snapshotJsonValue } from "@deepseek-ai/dsh-util-values";
import { scopeOf, scopeTarget } from "@deepseek-ai/dsh-scope";
import { MESSAGE_PROJECTION_EVENT_TYPES, SessionForkError, SessionLogOffset, SessionSeq, assertSourceEventReferences, buildForkSeed, buildSessionHeader, checkSessionLog, deriveEventMessage, needsInheritedSeedMarker, validateSessionEventData, validateSurfaceMetadata } from "@deepseek-ai/dsh-session";
import { ArraySessionData } from "@deepseek-ai/dsh-session-data";
import { callConfigEquals } from "@deepseek-ai/dsh-llm";
//#region lib/types/surface.js
/**
* The surface fold: replays `surfaceOp` markers and message projections over a
* session event log, as one complete pass ({@link foldSurface}) or
* incrementally behind `session.surface` ({@link SurfaceManager}).
*
* @module @deepseek-ai/dsh-session-store/surface
*/
/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Create an empty surface fold state. */
function createFoldState() {
	return {
		nodes: [],
		replaceGeneration: 0,
		contentGeneration: 0,
		projectedMessages: /* @__PURE__ */ new Map(),
		projections: /* @__PURE__ */ new Set()
	};
}
/** Resolve tool additions against their immutable historical request header. */
function assertDeveloperHeader(event, read) {
	if (event.type !== "developer/message") return;
	validateSessionEventData(event, `developer/message at seq ${event.seq}`);
	if (event.data.headerSeq === void 0) return;
	const headerSeq = event.data.headerSeq;
	const headerEvent = read(headerSeq);
	if (headerSeq >= event.seq || headerEvent?.type !== "request/header") throw new Error("developer/message headerSeq must reference an earlier request/header");
	for (const block of event.data.message.content) {
		if (block.type !== "tool-addition") continue;
		const definitions = headerEvent.data.header.tools?.filter((tool) => tool.name === block.toolName) ?? [];
		if (definitions.length !== 1) throw new Error(`developer/message tool-addition "${block.toolName}" must name exactly one tool in headerSeq ${headerSeq}`);
		const definition = definitions[0];
		if (typeof definition.description !== "string" || !isRecord(definition.parameters)) throw new Error(`developer/message tool-addition "${block.toolName}" requires a complete tool definition in headerSeq ${headerSeq}`);
		if (Object.hasOwn(definition, "deferLoading") && definition.deferLoading !== true) throw new Error("developer/message referenced tool deferLoading must be true when present");
	}
}
/** Locate one replacement range without mutating the current fold state. */
function replacementRange(state, op) {
	const startIdx = state.nodes.indexOf(op.startSeq);
	if (startIdx === -1) throw new Error(`surface replace: start seq ${op.startSeq} not found in surface`);
	const endIdx = state.nodes.indexOf(op.endSeq);
	if (endIdx === -1) throw new Error(`surface replace: end seq ${op.endSeq} not found in surface`);
	if (startIdx > endIdx) throw new Error(`surface replace: start seq ${op.startSeq} (index ${startIdx}) is after end seq ${op.endSeq} (index ${endIdx})`);
	return {
		startIdx,
		endIdx,
		shadowedSeqs: state.nodes.slice(startIdx, endIdx + 1)
	};
}
/**
* Deep structural equality over the session-event JSON value domain
* (null/boolean/number/string, arrays, plain objects). Replaces
* `node:util`'s isDeepStrictEqual to keep this module browser-safe.
*/
function isDeepEqualJson(a, b) {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, i) => isDeepEqualJson(item, b[i]));
	}
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	const aKeys = Object.keys(a);
	const bRecord = b;
	if (aKeys.length !== Object.keys(b).length) return false;
	return aKeys.every((key) => Object.hasOwn(b, key) && isDeepEqualJson(a[key], bRecord[key]));
}
/** Restrict a tool-result replacement to one current result's content. */
function assertToolResultRewrite(event, shadowedSeqs, read) {
	if (event.type !== "tool/result") return;
	if (shadowedSeqs.length !== 1) throw new Error("tool/result surface replacement must rewrite exactly one current node");
	for (const originalSeq of shadowedSeqs) {
		const original = read(originalSeq);
		if (original?.type !== "tool/result") throw new Error("tool/result surface replacement must target a current tool/result");
		const originalRest = { ...original.data };
		const replacementRest = { ...event.data };
		originalRest["message"] = {
			...original.data.message,
			content: null
		};
		replacementRest["message"] = {
			...event.data.message,
			content: null
		};
		if (!isDeepEqualJson(originalRest, replacementRest)) throw new Error("tool/result surface replacement may change only content");
	}
}
/**
* Protect the system prompt at surface node 0. A replacement covering node 0
* while that node is a `system/message` must itself be a `system/message` over
* exactly that node; later system nodes carry no protection and a compaction
* range may shadow them.
*/
function assertSystemHeadRewrite(event, state, startIdx, shadowedSeqs, read) {
	if (startIdx !== 0) return;
	if (read(state.nodes[0])?.type !== "system/message") return;
	if (event.type !== "system/message" || shadowedSeqs.length !== 1) throw new Error("surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node");
}
/** Validate one event at its replay boundary and prepare its atomic fold transition. */
function planSurfaceEvent(state, event, expectedSeq, events, baseSeq, projections, candidates) {
	if (event.seq !== expectedSeq) throw new Error(`session event seq ${event.seq} is not contiguous; expected ${expectedSeq}`);
	const surfaceOp = validateSurfaceMetadata(event);
	const read = (seq) => {
		const index = seq - baseSeq;
		return index < events.length ? events[index] : candidates?.[index - events.length];
	};
	assertDeveloperHeader(event, read);
	const projection = projections.find((item) => item.type === event.type);
	if (projection !== void 0) {
		let projectionEvents;
		return {
			kind: "project",
			projection,
			messages: projection.project(event, {
				nodes: state.nodes,
				get events() {
					return candidates === void 0 ? events : projectionEvents ??= [...events, ...candidates];
				},
				baseSeq,
				messages: state.projectedMessages
			})
		};
	}
	if (MESSAGE_PROJECTION_EVENT_TYPES.has(event.type)) throw new Error(`session event "${event.type}" requires a message projection; load its owning plugin or supply its projection definition`);
	if (surfaceOp === void 0) return;
	if (surfaceOp === "append") return {
		kind: "append",
		seq: event.seq
	};
	const range = replacementRange(state, surfaceOp);
	assertSourceEventReferences(event, range.shadowedSeqs);
	assertToolResultRewrite(event, range.shadowedSeqs, read);
	assertSystemHeadRewrite(event, state, range.startIdx, range.shadowedSeqs, read);
	return {
		kind: "replace",
		seq: event.seq,
		start: surfaceOp.startSeq,
		end: surfaceOp.endSeq,
		...range
	};
}
/** Apply one event and return replacement metadata only when one occurred. */
function applySurfaceEvent(state, event, expectedSeq, events, baseSeq, projections) {
	return applySurfacePlan(state, planSurfaceEvent(state, event, expectedSeq, events, baseSeq, projections));
}
/** Commit one previously validated surface transition. */
function applySurfacePlan(state, plan) {
	if (plan?.kind === "append") state.nodes.push(plan.seq);
	else if (plan?.kind === "replace") {
		state.nodes.splice(plan.startIdx, plan.endIdx - plan.startIdx + 1, plan.seq);
		state.replaceGeneration += 1;
		state.contentGeneration += 1;
	} else if (plan?.kind === "project") {
		for (const [seq, message] of plan.messages) state.projectedMessages.set(seq, message);
		state.projections.add(plan.projection);
		state.contentGeneration += 1;
	}
	if (plan?.kind !== "replace") return;
	return {
		seq: plan.seq,
		start: plan.start,
		end: plan.end,
		shadowedSeqs: plan.shadowedSeqs
	};
}
/**
* Replay a complete session log through the canonical surface fold.
* @param events - session events in contiguous seq order.
* @param projections - pure interpreters for plugin-owned message changes; required definitions must be supplied.
* @returns detached current sequences and replacement history.
* @throws when an interpreter is missing or an event violates its projection, surface metadata, source attribution, or replacement rules.
*/
function foldSurface(events, projections = []) {
	const state = createFoldState();
	const replacements = [];
	for (const [index, event] of events.entries()) {
		const replacement = applySurfaceEvent(state, event, SessionSeq(index), events, SessionLogOffset(0), projections);
		if (replacement !== void 0) replacements.push(replacement);
	}
	return {
		nodes: [...state.nodes],
		replacements,
		projectedMessages: new Map(state.projectedMessages)
	};
}
/** Incremental ordered surface view and append-boundary validator. */
var SurfaceManager = class {
	log;
	baseSeq;
	projections;
	/** Shared transition state; replacement history is not retained. */
	_state = createFoldState();
	/** Last processed absolute seq. */
	_lastProcessedSeq;
	/** Candidate already validated by `validateNext`, pending exact log admission. */
	_pendingPlan;
	/**
	* @param log - Contiguous complete log or loaded event window.
	* @param baseSeq - Absolute sequence of the window's first event.
	* @param projections - live borrowed definitions; removing a used definition invalidates further reads.
	*/
	constructor(log, baseSeq = SessionLogOffset(0), projections = []) {
		this.log = log;
		this.baseSeq = baseSeq;
		this.projections = projections;
		this._lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1);
	}
	/**
	* Validate the next candidate without mutating the committed surface.
	* @param event - candidate event that has not entered the log yet.
	*/
	validateNext(event) {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		const expectedSeq = SessionSeq(this.baseSeq + this.log.length);
		this._pendingPlan = {
			event,
			expectedSeq,
			plan: planSurfaceEvent(this._state, event, expectedSeq, this.log, this.baseSeq, this.projections)
		};
	}
	/**
	* Validate consecutive candidates against an isolated surface fold.
	* @param events - candidates immediately following the committed log.
	* @returns a callback adopting the validated fold after all candidates enter the log.
	*/
	prepareBatch(events) {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		const lastProcessedSeq = SessionSeq(this.baseSeq + this.log.length + events.length - 1);
		if (events.every((event) => (event.surfaceOp === void 0 || event.surfaceOp === "append") && !this.projections.some((projection) => projection.type === event.type))) {
			const plans = events.map((event, index) => planSurfaceEvent(this._state, event, SessionSeq(this.baseSeq + this.log.length + index), this.log, this.baseSeq, this.projections, events));
			return () => {
				for (const plan of plans) applySurfacePlan(this._state, plan);
				this._lastProcessedSeq = lastProcessedSeq;
				this._pendingPlan = void 0;
			};
		}
		const state = {
			...this._state,
			nodes: [...this._state.nodes],
			projectedMessages: new Map(this._state.projectedMessages),
			projections: new Set(this._state.projections)
		};
		const plans = events.map((event, index) => {
			const plan = planSurfaceEvent(state, event, SessionSeq(this.baseSeq + this.log.length + index), this.log, this.baseSeq, this.projections, events);
			applySurfacePlan(state, plan);
			return plan;
		});
		return () => {
			for (const plan of plans) applySurfacePlan(this._state, plan);
			this._lastProcessedSeq = lastProcessedSeq;
			this._pendingPlan = void 0;
		};
	}
	/** Monotonic count of folded positional replacements. */
	get replaceGeneration() {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		return this._state.replaceGeneration;
	}
	/** Monotonic count of committed changes to existing model-visible content. */
	get contentGeneration() {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		return this._state.contentGeneration;
	}
	/**
	* Project one message with every committed message projection applied.
	* @param event - message-producing or log-only event.
	* @returns its immutable projected message, or null when it produces none.
	*/
	deriveEventMessage(event) {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		return deriveEventMessage(event, this._state.projectedMessages);
	}
	/** Surface event sequences in model-visible order. */
	get nodes() {
		this._assertProjections();
		if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta();
		return this._state.nodes;
	}
	/** System nodes in surface order, including nodes whose content array is empty; scans current nodes on each read. */
	get systemNodes() {
		const systems = [];
		for (const seq of this.nodes) {
			const event = this.log[seq - this.baseSeq];
			if (event?.type === "system/message") systems.push({
				seq,
				isEmpty: event.data.message.content.length === 0
			});
		}
		return systems;
	}
	/** Fold events appended since the previous access. */
	_processDelta() {
		const tailSeq = this.baseSeq + this.log.length - 1;
		for (let seq = this._lastProcessedSeq + 1; seq <= tailSeq; seq++) {
			const index = seq - this.baseSeq;
			const event = this.log[index];
			const pending = this._pendingPlan;
			if (pending?.event === event && pending.expectedSeq === seq) applySurfacePlan(this._state, pending.plan);
			else applySurfaceEvent(this._state, event, SessionSeq(seq), this.log, this.baseSeq, this.projections);
			if (pending !== void 0 && pending.expectedSeq <= seq) this._pendingPlan = void 0;
			this._lastProcessedSeq = SessionSeq(seq);
		}
	}
	/** Cached messages cannot outlive the definitions that interpreted their log. */
	_assertProjections() {
		const candidate = this._pendingPlan;
		const pending = candidate !== void 0 && this.log[candidate.expectedSeq - this.baseSeq] === candidate.event ? candidate.plan : void 0;
		const required = pending?.kind === "project" ? [...this._state.projections, pending.projection] : this._state.projections;
		for (const projection of required) if (!this.projections.includes(projection)) throw new Error(`session message projection "${projection.type}" was removed or replaced; restore the session with its owning plugin`);
	}
};
//#endregion
//#region lib/types/request-header.js
/**
* Request-header reconstruction utilities over full `request/header` session
* events. Anyone holding a session log reconstructs the {@link EpochHeader}
* any request was built under by taking the latest canonical snapshot; the
* loop uses the same equality helper to avoid logging unchanged headers. The
* route metadata of `request/context` events is reconstructed the same way.
*
* @module @deepseek-ai/dsh-session-store/request-header
*/
/**
* Normalize a header to canonical form: an empty tool list becomes an absent
* field, matching how requests are built. Logging, folding, and comparison use
* this one representation.
* @param header - the header to normalize (not mutated).
* @returns the canonical header.
*/
function canonicalHeader(header) {
	const adapterDefaults = header.adapterDefaults;
	return {
		config: header.config,
		...adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true ? { adapterDefaults } : {},
		...header.tools !== void 0 && header.tools.length > 0 ? { tools: header.tools } : {}
	};
}
/** Canonical JSON equality for tool schemas assembled through the same path. */
function sameSchema(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}
/**
* Field-wise equality over canonical headers. Tool schemas compare in order.
* @param a - one canonical header.
* @param b - the other.
* @returns whether config, adapter defaults, and tools all match.
*/
function headerEquals(a, b) {
	if (!callConfigEquals(a.config, b.config) || a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort || a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens) return false;
	const at = a.tools ?? [];
	const bt = b.tools ?? [];
	return at.length === bt.length && at.every((tool, i) => sameSchema(tool, bt[i]));
}
/** Request-header transition: a `request/header` event yields its canonical header; any other event returns `state` itself. */
function applyRequestHeader(state, event) {
	return event.type === "request/header" ? canonicalHeader(event.data.header) : state;
}
/** Request-context transition: a `request/context` event yields a copy of its route metadata; any other event returns `state` itself. */
function applyRequestContext(state, event) {
	return event.type === "request/context" ? { ...event.data } : state;
}
/**
* State definition that `Session.requestHeader()` reads: the canonical
* {@link EpochHeader} of the latest `request/header` event, or `null` before
* the first one.
*/
const requestHeaderStateDefinition = {
	key: "requestHeader",
	init: () => null,
	apply: applyRequestHeader
};
/**
* State definition that `Session.requestContext()` reads: a copy of the latest
* `request/context` event's route metadata, or `null` before the first one.
*/
const requestContextStateDefinition = {
	key: "requestContext",
	init: () => null,
	apply: applyRequestContext
};
//#endregion
//#region lib/types/tool-history.js
/** Stateful reconstruction of historical tool definitions for request projection. */
/** Folds committed headers and developer messages independently of model capability. */
var ToolHistoryProjection = class {
	/** Historical declarations indexed by the header sequence referenced by additions. */
	headers = /* @__PURE__ */ new Map();
	/** Definitions retained in the current declaration series, including removed tools. */
	declared = /* @__PURE__ */ new Map();
	/** Active definitions from the latest request header. */
	active = [];
	/** Active names reconstructed from the baseline and recorded updates. */
	available = /* @__PURE__ */ new Set();
	/** Header that starts the current declaration series; absent before the first header. */
	baselineSeq;
	/** Immutable request snapshot of the current baseline and resolved updates. */
	history = deepFreeze({
		tools: [],
		updates: []
	});
	/**
	* Consume the next committed event in log order.
	* @param event - a session event, including inherited events during restoration.
	*/
	apply(event) {
		if (event.type === "request/header") {
			const tools = event.data.header.tools ?? [];
			this.headers.set(event.seq, tools);
			const redeclared = tools.some((tool) => {
				const before = this.declared.get(tool.name);
				return before !== void 0 && JSON.stringify(before) !== JSON.stringify(tool);
			});
			if (this.baselineSeq === void 0 || event.data.reason === "series" || event.data.startsSeries || redeclared) {
				this.baselineSeq = event.seq;
				this.declared = new Map(tools.map((tool) => [tool.name, tool]));
				this.history = deepFreeze({
					tools,
					updates: []
				});
				this.available = new Set(tools.map((tool) => tool.name));
			}
			this.active = tools;
		} else if (event.type === "developer/message") {
			const { message, headerSeq } = event.data;
			const definitions = headerSeq === void 0 ? [] : this.headers.get(headerSeq);
			const additions = message.content.flatMap((block) => {
				if (block.type !== "tool-addition") return [];
				const tool = definitions?.find((tool) => tool.name === block.toolName);
				if (tool === void 0) throw new Error(`tool history: missing definition for ${block.toolName}`);
				return [tool];
			});
			for (const tool of additions) this.declared.set(tool.name, tool);
			for (const block of message.content) if (block.type === "tool-addition") this.available.add(block.toolName);
			else if (block.type === "tool-removal") this.available.delete(block.toolName);
			this.history = deepFreeze({
				tools: this.history.tools,
				updates: [...this.history.updates, {
					messageId: message.id,
					additions
				}]
			});
		}
	}
	/**
	* Read an immutable snapshot; subsequent events do not mutate it.
	* @returns initial declarations and historically resolved additions for the current series.
	*/
	snapshot() {
		if (this.active.length !== this.available.size || this.active.some((tool) => !this.available.has(tool.name))) return deepFreeze({
			tools: this.active,
			updates: []
		});
		return this.history;
	}
};
//#endregion
//#region lib/types/validation.js
/**
* Complete session log validation without constructing a Session.
* @module @deepseek-ai/dsh-session-store/validation
*/
/**
* Admit one validated event through the surface transition.
* @param event - validated event at `index`, not yet in the log `surface` reads.
* @param index - position in the log being replayed.
* @param surface - incremental surface validator carrying the message interpreters.
* @throws `invalid seed event at index <index>: …` when the surface rejects the event.
*/
function replaySurfaceEvent(event, index, surface) {
	try {
		surface.validateNext(event);
	} catch (error) {
		throw new Error(`invalid seed event at index ${index}: ${error instanceof Error ? error.message : "invalid surface metadata"}`);
	}
}
/**
* Replay validated events through the surface in order and push each accepted event into `log`, which `surface` reads.
* Each event passes the surface transition before it enters `log`.
* @param events - events accepted by `checkSessionLog`.
* @param log - empty log that `surface` was constructed over.
* @param surface - incremental surface validator carrying the message interpreters.
* @throws on the first invalid surface transition; `log` then holds the accepted prefix.
*/
function replaySurfaceEvents(events, log, surface) {
	for (const [index, event] of events.entries()) {
		replaySurfaceEvent(event, index, surface);
		log.push(event);
	}
}
/**
* Validate a header and event log without constructing a Session. It runs the
* two stages Session construction runs: first the structural checks on the
* header, event envelopes, sequences, and inherited cut, then surface replay
* in event order. Because the stages do not interleave, a log with several
* invalid points can report a different first error than an interleaved
* per-event check.
* Without `eventState` the checks match `Session.create`: events and header are
* copied before validation. With it they match `Session.fromRestore`, which
* validates and deeply freezes `header` in place and leaves events uncopied.
* Embedded Assistant streams are not replayed.
* @param header - header whose `id` is the Session identity.
* @param events - seed events; omitted means no seed.
* @param inheritedEventCount - exact fork-inherited prefix length; required when `header.isSeeded`.
* @param eventState - aliasing state of adopted events; omitted for borrowed events.
* @param projections - message interpreters for plugin-owned events.
* @throws on the first invalid header field, event envelope, sequence, or inherited cut, then on the first invalid surface transition.
*/
function validateSessionLog(header, events, inheritedEventCount, eventState, projections = []) {
	const checked = checkSessionLog(header.id, header, events, inheritedEventCount, eventState ?? "snapshot");
	const log = [];
	replaySurfaceEvents(checked.events, log, new SurfaceManager(log, SessionLogOffset(0), projections));
}
//#endregion
//#region lib/types/preparation.js
/**
* Ownership of one unpublished Session before registry publication.
* @module @deepseek-ai/dsh-session-store/preparation
*/
/**
* One exact unpublished Session and the provider state that keeps it usable.
* Disposal is synchronous and idempotent. Providers decide whether release
* returns the Session to a cache or discards it; publication may consume that
* state before disposal, making the callback a no-op.
*/
var SessionPreparation = class SessionPreparation {
	options;
	released = false;
	/** The exact Session to use for setup and publication. */
	session;
	constructor(session, options) {
		this.options = options;
		this.session = session;
	}
	/**
	* Wrap an unpublished Session in one preparation lifetime.
	* @param session - exact unpublished Session.
	* @param options - optional provider release behavior.
	* @returns a preparation disposed after publication or rollback.
	*/
	static create(session, options) {
		return new SessionPreparation(session, options ?? {});
	}
	/** Release provider state once when this preparation leaves its caller. */
	[Symbol.dispose]() {
		if (this.released) return;
		this.released = true;
		this.options.release?.();
	}
};
//#endregion
//#region lib/types/index.js
/**
* Event-sourced session service: append-only session log, in-memory store, and
* the derived LLM message history. Persistence is a plugin concern (subscribe
* to `session/event`, drain on `session/flush`).
*
* @module @deepseek-ai/dsh-session-store
*/
/** Resolve one listener snapshot, including Cordis's internal dispatch checks. */
function collectSessionCallbacks(ctx, args) {
	return [...ctx.events.dispatch("emit", args)];
}
/** Invoke one resolved observe-only listener snapshot with per-listener containment. */
function invokeContainedSessionObservers(ctx, name, id, args, callbacks) {
	for (const callback of callbacks) try {
		const returned = callback(...args);
		Promise.resolve(returned).catch((error) => {
			ctx.logger.warn(`session "${id}": ${name} listener rejected: ${String(error)}`);
		});
	} catch (error) {
		ctx.logger.warn(`session "${id}": ${name} listener threw: ${String(error)}`);
	}
}
/** Store-owned Sessions retain a null entry while unentered; absent keys are independent. */
const attachments = /* @__PURE__ */ new WeakMap();
/**
* Grammar of a {@link PluginRecordType}: `plugin:` followed by
* slash-separated segments of lowercase letters, digits, `.`, `_`, and `-`,
* each segment starting with a letter or digit.
*/
const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;
/**
* Whether one event type name follows the plugin record grammar.
* @param type - an event type name.
* @returns whether the name is a {@link PluginRecordType}.
*/
function isPluginRecordType(type) {
	return PLUGIN_RECORD_TYPE.test(type);
}
/**
* Type one constructed plugin record as a log event after checking its type
* against the plugin record grammar. A restored Session already holds events
* whose types are outside `SessionEventMap` when they are marked ignorable;
* a plugin record is such an event.
* @param value - the frozen record envelope built by {@link Session}.
* @throws when the record type is outside the plugin record grammar.
*/
function assertPluginRecordEvent(value) {
	const { type } = value;
	if (!isPluginRecordType(type)) throw new Error(`plugin record type "${type}" must be "plugin:" followed by lowercase slash-separated segments`);
}
/** Module-private access to {@link Session}'s record commit, assigned once by its static block. */
let commitPluginRecord;
/**
* Append one experimental plugin record: an event marked `ignorable` whose
* type is declared in {@link PluginRecordMap}, outside {@link SessionEventMap}.
* The plugin record catalog lists it separately from released event schemas.
* A reader that does not recognize the type retains and skips the record, which never
* enters the model-visible surface, and fork and resume carry it with the rest
* of the log. A Session format migration retains records on a best-effort
* basis, so a record holds plugin-owned state that its owner can lose without
* changing how the rest of the log is interpreted.
*
* Only production source under `packages/experimental/` may call this
* function; the `verify-plugin-record-callers` gate rejects any other
* production caller in this repository. Read records back with
* {@link pluginRecordOf}.
* @param session - the Session whose log receives the record.
* @param type - declared record name: `plugin:` followed by slash-separated
*   segments of lowercase letters, digits, `.`, `_`, and `-`, each starting
*   with a letter or digit.
* @param data - JSON payload, snapshotted before it enters the log.
* @returns the sequence number of the committed record.
* @throws when a store-owned Session is unentered or its creation announcement
*   has not completed, when `type` is outside
*   that grammar, when `data` is not losslessly
*   JSON-serializable, or when the call reenters another append's publication;
*   a rejected record does not change the log.
*/
function appendPluginRecord(session, type, data) {
	return commitPluginRecord(session, type, data);
}
/**
* Read one committed event as a plugin record. The V3-to-V4 format edge also
* renames each unknown ignorable V3 event into the `plugin:` namespace, so an
* owner names its records under its own package name and validates `data`.
* @param event - any committed Session event, live or restored.
* @returns the record, or undefined when the event is not an ignorable event
*   whose type follows the plugin record grammar.
*/
function pluginRecordOf(event) {
	const type = event.type;
	if (event.ignorable !== true || !isPluginRecordType(type)) return void 0;
	return {
		type,
		seq: event.seq,
		time: event.time,
		data: event.data
	};
}
/** Copy live append inputs before sequence assignment. */
function snapshotAppend(type, data, opts, subject) {
	const surfaceOp = opts?.surfaceOp;
	const sourceEventSeqs = opts?.sourceEventSeqs;
	const dataSnapshot = snapshotJsonValue(data);
	if (dataSnapshot === void 0) throw new Error(`${subject} carries non-JSON-serializable data`);
	const surface = snapshotJsonValue({
		...sourceEventSeqs === void 0 ? {} : { sourceEventSeqs },
		...surfaceOp === void 0 ? {} : { surfaceOp }
	});
	if (surface === void 0) throw new Error(`${subject} carries non-JSON-serializable surface metadata`);
	return {
		type,
		data: dataSnapshot,
		surface
	};
}
/** Construct and validate one live event from detached inputs. */
function createAppendEvent(snapshot, seq) {
	const { type, data, surface } = snapshot;
	const event = deepFreeze({
		type,
		seq,
		time: Date.now(),
		data,
		...surface
	});
	validateSessionEventData(event, `session event "${type}" at seq ${seq}`);
	return event;
}
/**
* An event-sourced session: an append-only log of {@link SessionEvent}s.
*
* Plain class (not a Service) — create live instances via
* `ctx.sessions.create()` and detached instances via {@link create}.
* Seeding with an existing event log replays/forks a session.
*/
var Session = class Session {
	/**
	* Surface-accepted references to the data's events, read by the surface and
	* the incremental folds. Transitional: it holds the same event objects as the
	* data's log, and every append pushes to both.
	*/
	log = [];
	/** The data this Session was constructed from; every append and event read goes through it. */
	data;
	batchPublication;
	/** Single incremental owner of surface acceptance and projection state. */
	surfaceManager;
	get surface() {
		return this.surfaceManager;
	}
	header;
	inheritedEventCount;
	get id() {
		return this.header.id;
	}
	firstLiveSeq;
	firstLifecycleSeq;
	/**
	* Create a detached session by validating and snapshotting borrowed seed
	* events and storage metadata.
	* @param id - session identity.
	* @param seed - optional borrowed replay or fork events.
	* @param header - optional borrowed storage metadata.
	* @param inheritedEventCount - exact fork-inherited prefix length for a seeded header.
	* @param projections - pure interpreters for plugin-owned message changes.
	* @returns a detached session.
	* @throws when a seed event requires a missing message interpreter or fails validation.
	*/
	static create(id, seed, header, inheritedEventCount, projections) {
		return Session.fromData(new ArraySessionData(checkSessionLog(id, header, seed, inheritedEventCount, "snapshot")), {
			mode: "create",
			...projections === void 0 ? {} : { projections }
		});
	}
	/**
	* Restore a detached session by adopting an independently owned or deeply frozen seed.
	* Runtime-required event fields, event envelopes, sequence continuity, surface
	* transitions, and header fields are validated without copying or freezing events.
	* Embedded Assistant streams remain opaque until a stream consumer or storage
	* verifier reads them.
	* @param id - restored session identity.
	* @param seed - independently owned or deeply frozen events.
	* @param header - independently owned storage metadata.
	* @param inheritedEventCount - exact fork-inherited prefix length decoded from storage.
	* @param eventState - aliasing state carried from the operation that produced the seed.
	* @param projections - pure interpreters for plugin-owned message changes.
	* @returns a restored detached session.
	* @throws when a seed event requires a missing message interpreter or fails validation.
	*/
	static fromRestore(id, seed, header, inheritedEventCount, eventState, projections) {
		return Session.fromData(new ArraySessionData(checkSessionLog(id, header, seed, inheritedEventCount, eventState)), {
			mode: "restore",
			...projections === void 0 ? {} : { projections }
		});
	}
	/**
	* Construct a detached Session over data that no other Session was
	* constructed from: replay its events through the surface and append the
	* marker that `mode` requires. Appends go through the data.
	* @param data - writable data whose header, events, and inherited cut are validated.
	* @param options.mode - `create` for new data, `restore` for opened stored data.
	* @param options.projections - pure interpreters for plugin-owned message changes.
	* @returns a detached session.
	* @throws when an event fails surface replay or requires a missing message interpreter.
	*/
	static fromData(data, options) {
		return new Session(data, options.mode, options.projections);
	}
	constructor(data, mode, projections = []) {
		this.data = data;
		this.surfaceManager = new SurfaceManager(this.log, SessionLogOffset(0), projections);
		replaySurfaceEvents(data.snapshotEvents(), this.log, this.surfaceManager);
		this.firstLiveSeq = SessionLogOffset(this.log.length);
		this.header = data.header;
		const inheritedEventCount = data.inheritedEventCount;
		this.inheritedEventCount = inheritedEventCount;
		this.firstLifecycleSeq = mode === "create" && this.header.isSeeded ? inheritedEventCount : this.firstLiveSeq;
		if (mode === "create" && needsInheritedSeedMarker(this.header, this.log, inheritedEventCount)) this.append("session/end-seed", { inherited: true });
		else if ((mode === "restore" || !this.header.isSeeded && !data.isEmpty) && this.log.at(-1)?.type !== "session/end-seed") this.append("session/end-seed", {});
	}
	/**
	* Return the immutable event stored at one exact sequence number.
	* @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
	* See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
	* @param seq - event sequence number.
	* @returns the accepted event, or undefined when the log does not contain it.
	*/
	eventAt(seq) {
		return this.data.eventAt(seq);
	}
	/**
	* Materialize an immutable snapshot of a half-open event sequence range.
	* A full current snapshot is reused until the next append; every previously
	* returned snapshot remains stable after later appends.
	* @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
	* See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
	* @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
	* @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
	* @returns a frozen array of the selected deeply frozen events.
	*/
	snapshotEvents(fromSeq = SessionLogOffset(0), toSeqExclusive = this.seq) {
		return this.data.snapshotEvents(fromSeq, toSeqExclusive);
	}
	/**
	* Read an immutable snapshot of a half-open event sequence range.
	* The range is captured when the call starts; later appends do not change the result.
	* @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
	* @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
	* @returns a frozen array of the selected deeply frozen events.
	*/
	readEvents(fromSeq = SessionLogOffset(0), toSeqExclusive = this.seq) {
		return this.data.readEvents(fromSeq, toSeqExclusive);
	}
	/**
	* Return the read-only view of this Session's data: the same object on every
	* call, sharing the log and seeing later appends.
	* @returns the data's view.
	*/
	readonlyView() {
		return this.data.readonlyView();
	}
	/**
	* Return this Session's events after its fork-inherited prefix.
	* @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
	* See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
	* @returns a fresh array containing child-owned events in log order.
	*/
	ownEvents() {
		return this.snapshotEvents(this.inheritedEventCount);
	}
	isOwnSeq(seq) {
		return seq >= this.inheritedEventCount && seq < this.seq;
	}
	get seq() {
		return this.data.seq;
	}
	get currentBatchPublication() {
		return this.batchPublication;
	}
	append(type, data, ...opts) {
		if (typeof type !== "string") return this.#appendEvents(type);
		this.publicationEntry();
		const snapshot = snapshotAppend(type, data, opts[0], `session event "${type}"`);
		const entry = this.publicationEntry();
		const event = createAppendEvent(snapshot, SessionSeq(this.log.length));
		this.commit(event, entry);
		return event;
	}
	/**
	* Validate and publish consecutive events together. Observers see the complete log.
	* @param inputs - event payloads and surface intents in commit order.
	* @returns immutable committed events in the same order.
	* @throws before changing the log if any candidate or synchronous dispatch validation fails.
	*/
	#appendEvents(inputs) {
		this.publicationEntry();
		if (inputs.length === 0) return [];
		const snapshots = Array.from({ length: inputs.length }, (_, index) => {
			const input = inputs.at(index);
			if (input === void 0) throw new Error(`session batch has an empty member at index ${index}`);
			const [type, data, surfaceOpts] = input;
			return snapshotAppend(type, data, surfaceOpts, `session batch member ${index} ("${type}")`);
		});
		const entry = this.publicationEntry();
		const startSeq = this.log.length;
		const events = snapshots.map((snapshot, index) => createAppendEvent(snapshot, SessionSeq(startSeq + index)));
		const acceptSurface = this.surfaceManager.prepareBatch(events);
		if (entry !== void 0) entry.appending = true;
		try {
			const publications = entry === void 0 ? [] : events.map((event) => {
				const args = [this, event];
				return {
					event,
					args,
					callbacks: collectSessionCallbacks(entry.emitCtx, [
						entry.carrier,
						"session/event",
						...args
					])
				};
			});
			for (const event of events) this.log.push(event);
			this.data.append(events);
			acceptSurface();
			if (entry !== void 0) for (const { event, args, callbacks } of publications) {
				this.batchPublication = event;
				invokeContainedSessionObservers(entry.emitCtx, "session/event", entry.id, args, callbacks);
			}
		} finally {
			this.batchPublication = void 0;
			if (entry !== void 0) {
				entry.appending = false;
				if (entry.detachRequested) entry.detach();
			}
		}
		return events;
	}
	static {
		commitPluginRecord = (session, type, data) => session.#appendRecord(type, data);
	}
	/**
	* Commit one plugin record; {@link appendPluginRecord} is the only caller.
	* @param type - record type, checked against the plugin record grammar.
	* @param data - JSON payload, snapshotted before it enters the log.
	* @returns the record's sequence number.
	*/
	#appendRecord(type, data) {
		this.publicationEntry();
		const dataSnapshot = snapshotJsonValue(data);
		if (dataSnapshot === void 0) throw new Error(`plugin record "${type}" carries non-JSON-serializable data`);
		const entry = this.publicationEntry();
		const record = deepFreeze({
			type,
			seq: SessionSeq(this.log.length),
			time: Date.now(),
			data: dataSnapshot,
			ignorable: true
		});
		assertPluginRecordEvent(record);
		this.commit(record, entry);
		return record.seq;
	}
	/**
	* Require announced membership for store-owned Sessions and refuse reentrant publication.
	* @returns the current store attachment, or undefined for an independent Session.
	*/
	publicationEntry() {
		const entry = attachments.get(this);
		if (entry === null) throw new Error(`session "${this.id}" cannot append outside a SessionStore`);
		if (entry !== void 0 && entry.announcement !== "complete") throw new Error(`session "${this.id}" cannot append before session/created completes`);
		if (entry?.appending) throw new Error("session append cannot reenter while another append is being published");
		return entry;
	}
	/**
	* Accept one frozen candidate at the next sequence number, enter it into the
	* log, and notify `session/event` observers with per-listener containment.
	* @param event - the candidate built at the current log length.
	* @param entry - the attachment read before the candidate was built.
	*/
	commit(event, entry) {
		this.surfaceManager.validateNext(event);
		if (entry !== void 0) entry.appending = true;
		try {
			const callbackArgs = [this, event];
			const callbacks = entry === void 0 ? void 0 : collectSessionCallbacks(entry.emitCtx, [
				entry.carrier,
				"session/event",
				...callbackArgs
			]);
			this.log.push(event);
			this.data.append([event]);
			if (entry !== void 0 && callbacks !== void 0) invokeContainedSessionObservers(entry.emitCtx, "session/event", entry.id, callbackArgs, callbacks);
		} finally {
			if (entry !== void 0) {
				entry.appending = false;
				if (entry.detachRequested && entry.announcement !== "dispatching") entry.detach();
			}
		}
	}
	/** Header {@link requestHeader} froze last; the same object is not frozen again. */
	frozenHeader;
	/**
	* The {@link EpochHeader} in force after the log's last header event — the
	* header the NEXT request will be compared against — or undefined before
	* the first `request/header` snapshot. Read by evaluating
	* `requestHeaderStateDefinition` over this Session's data, so each header
	* event is folded once.
	* @returns the immutable header, or undefined when no header event exists yet.
	*/
	requestHeader() {
		const header = this.data.evaluateState(requestHeaderStateDefinition) ?? void 0;
		if (header !== void 0 && header !== this.frozenHeader) this.frozenHeader = deepFreeze(header);
		return header;
	}
	/** Route metadata {@link requestContext} froze last; the same object is not frozen again. */
	frozenContext;
	/**
	* Return the latest resolved route metadata, or `undefined` before the first
	* `request/context` event. Read by evaluating `requestContextStateDefinition`
	* over this Session's data, so each event is folded once.
	* @returns the latest immutable route metadata.
	*/
	requestContext() {
		const context = this.data.evaluateState(requestContextStateDefinition) ?? void 0;
		if (context !== void 0 && context !== this.frozenContext) this.frozenContext = deepFreeze(context);
		return context;
	}
	/** Cached historical tool definitions and updates for request projection. */
	toolHistoryProjection = new ToolHistoryProjection();
	/** Index of the next committed event not yet consumed by the tool-history fold. */
	toolHistorySeq = 0;
	toolHistory() {
		for (const event of this.log.slice(this.toolHistorySeq)) this.toolHistoryProjection.apply(event);
		this.toolHistorySeq = this.log.length;
		return this.toolHistoryProjection.snapshot();
	}
	/** The derived-message cache: frozen projections, extended per unseen node. */
	derived = [];
	/** Surface position (nodes projected) the cache has reached. */
	derivedNodes = 0;
	/** {@link SurfaceManager.contentGeneration} the cache was built under. */
	derivedGeneration = 0;
	deriveMessages() {
		const surface = this.surface;
		const nodes = surface.nodes;
		const generation = surface.contentGeneration;
		if (generation !== this.derivedGeneration) {
			this.derived = [];
			this.derivedNodes = 0;
			this.derivedGeneration = generation;
		}
		for (const seq of nodes.slice(this.derivedNodes)) {
			const msg = this.deriveEventMessage(this.log[seq]);
			if (msg) this.derived.push(msg);
		}
		this.derivedNodes = nodes.length;
		return [...this.derived];
	}
	deriveEventMessage(event) {
		return this.surfaceManager.deriveEventMessage(event);
	}
};
/**
* In-memory session store (`ctx.sessions`).
*
* Persistence is intentionally not implemented here — the agent lifecycle
* attaches a session-log writer to each published session's write handle;
* a session published outside that lifecycle persists nothing.
*/
var SessionStore = class extends Service {
	store = /* @__PURE__ */ new Map();
	counter = 0;
	projections = [];
	get messageProjections() {
		return this.projections;
	}
	registerMessageProjection(projection) {
		if (this.projections.some((item) => item.type === projection.type)) throw new Error(`session message projection "${projection.type}" is already registered`);
		return this.ctx.effect(() => {
			this.projections.push(projection);
			return () => {
				this.projections.splice(this.projections.indexOf(projection), 1);
			};
		}, "sessions.registerMessageProjection()");
	}
	constructor(ctx) {
		super(ctx, "sessions");
		ctx.inject(["typert"], (typeCtx) => {
			typeCtx.typert.lookups.register("session", {
				parameter: "session",
				wire: "sessionId",
				resource: "session",
				hostTypeSymbol: "@deepseek-ai/dsh-session#Session",
				wireTypeSymbol: "@deepseek-ai/dsh-session/types#SessionId",
				resolve: (sessionId) => this.get(sessionId)
			});
		});
	}
	create(id, options) {
		const session = this.prepare(id, options);
		this.ctx.effect(function* () {
			yield this.enter(session);
			this.announce(session);
		}.bind(this), "sessions.create()");
		return session;
	}
	prepare(id, options) {
		let sessionId;
		if (id === void 0) do
			sessionId = brandString(`session-${++this.counter}`);
		while (this.store.has(sessionId));
		else sessionId = brandString(id);
		if (this.store.has(sessionId)) throw new Error(`session "${sessionId}" already exists`);
		if (options !== void 0) {
			const { eventState } = options;
			switch (eventState) {
				case "detached":
				case "shared-frozen": {
					const session = Session.fromRestore(sessionId, options.seed, options.meta, options.inheritedEventCount, eventState, this.projections);
					attachments.set(session, null);
					return session;
				}
				case void 0: break;
				/* v8 ignore next -- closed-union exhaustiveness guard */
				default: assertNever(eventState, "SessionStore.prepare event state");
			}
		}
		const header = buildSessionHeader(sessionId, options?.meta);
		const session = Session.create(sessionId, options?.seed, header, options?.inheritedEventCount, this.projections);
		attachments.set(session, null);
		return session;
	}
	/**
	* Construct a store-owned, unentered Session from data that no other Session
	* was constructed from, with the store's message interpreters. Pairs with
	* {@link enter} + {@link announce} like {@link prepare}.
	* @param data - writable data; the caller still owns it when this throws.
	* @param options.mode - `create` for new data, `restore` for opened stored data.
	* @returns the store-owned session, not yet entered and read-only until announced.
	* @throws if a session with the data's id already exists or surface replay fails.
	*/
	prepareFromData(data, options) {
		const id = data.header.id;
		if (this.store.has(id)) throw new Error(`session "${id}" already exists`);
		const session = Session.fromData(data, {
			mode: options.mode,
			projections: this.projections
		});
		attachments.set(session, null);
		return session;
	}
	enter(session) {
		const id = session.id;
		const carrier = scopeTarget(session, scopeOf(this.ctx));
		if (this.store.has(id)) throw new Error(`session "${id}" already exists`);
		if (attachments.get(session) != null) throw new Error(`session "${id}" is already attached to a store`);
		const entry = {
			id,
			session,
			carrier,
			emitCtx: this.ctx,
			announcement: "pending",
			appending: false,
			detachRequested: false,
			detach: () => {
				this.detachEntered(entry);
			}
		};
		this.store.set(id, entry);
		attachments.set(session, entry);
		let entered = true;
		const detach = () => {
			if (!entered) return;
			entered = false;
			if (entry.announcement === "dispatching" || entry.appending) {
				entry.detachRequested = true;
				return;
			}
			entry.detach();
		};
		return detach;
	}
	/** Remove one exact entered session and emit its paired disposal when announced. */
	detachEntered(entry) {
		entry.detachRequested = false;
		/* v8 ignore next -- enter() rejects replacement while this single-shot detach capability is live. */
		if (this.store.get(entry.id) !== entry) return;
		this.store.delete(entry.id);
		attachments.set(entry.session, null);
		if (entry.announcement !== "pending") this.emitDisposed(entry);
	}
	announce(session) {
		const entry = this.liveEntryFor(session);
		if (entry.announcement !== "pending") throw new Error(`session "${entry.id}" was already announced`);
		const callbackArgs = [session];
		entry.announcement = "dispatching";
		try {
			const callbacks = collectSessionCallbacks(this.ctx, [
				entry.carrier,
				"session/created",
				session
			]);
			for (const callback of callbacks) {
				const returned = callback(...callbackArgs);
				Promise.resolve(returned).catch((error) => {
					this.ctx.logger.warn(`session "${entry.id}": session/created listener rejected: ${String(error)}`);
				});
			}
			entry.announcement = "complete";
		} catch (error) {
			entry.announcement = "failed";
			throw error;
		} finally {
			if (entry.detachRequested) entry.detach();
		}
	}
	/** Emit the paired teardown notification with per-listener containment. */
	emitDisposed(entry) {
		const callbackArgs = [entry.session];
		try {
			const callbacks = collectSessionCallbacks(this.ctx, [
				entry.carrier,
				"session/disposed",
				entry.session
			]);
			invokeContainedSessionObservers(this.ctx, "session/disposed", entry.id, callbackArgs, callbacks);
		} catch (error) {
			this.ctx.logger.warn(`session "${entry.id}": session/disposed dispatch threw: ${String(error)}`);
		}
	}
	async flush(session) {
		const { carrier } = this.liveEntryFor(session);
		const callbackArgs = [session];
		const callbacks = collectSessionCallbacks(this.ctx, [
			carrier,
			"session/flush",
			session
		]);
		const failure = (await Promise.allSettled(callbacks.map((callback) => {
			try {
				return callback(...callbackArgs);
			} catch (error) {
				return Promise.reject(error);
			}
		}))).find((result) => result.status === "rejected");
		if (failure !== void 0) throw failure.reason;
		return callbacks.length > 0;
	}
	/** Return the exact live entry; detached/prepared objects reject. */
	liveEntryFor(session) {
		const entry = attachments.get(session);
		if (entry == null || this.store.get(entry.id) !== entry) throw new Error(`session "${session.id}" is not live in this store`);
		return entry;
	}
	get(id) {
		return this.store.get(id)?.session;
	}
	list() {
		return [...this.store.values()].map((entry) => entry.session);
	}
	fork(source, boundary, childSessionId) {
		if (childSessionId !== void 0 && this.get(childSessionId) !== void 0) throw new SessionForkError(`session "${childSessionId}" already exists`, "SESSION_ALREADY_EXISTS");
		const liveSource = this._resolveForkSource(source);
		const events = liveSource.snapshotEvents();
		const resolved = this._forkBoundary(liveSource.id, events, boundary);
		const seed = resolved === void 0 ? [] : buildForkSeed(events, resolved);
		return this.create(childSessionId, {
			seed,
			inheritedEventCount: SessionLogOffset(resolved === void 0 ? 0 : resolved + 1),
			meta: {
				...liveSource.header.cwd !== void 0 ? { cwd: liveSource.header.cwd } : {},
				isSeeded: true
			}
		});
	}
	_forkBoundary(sessionId, events, requestedBoundary) {
		const lastEvent = events.at(-1);
		let boundary;
		if (requestedBoundary !== void 0) boundary = requestedBoundary;
		else {
			if (lastEvent === void 0) return void 0;
			boundary = lastEvent.seq;
		}
		if (!Number.isSafeInteger(boundary) || boundary < 0) throw new SessionForkError(`fork boundary for session "${sessionId}" must be a non-negative safe integer, got ${String(boundary)}`, "INVALID_BOUNDARY");
		if (boundary >= events.length) {
			const lastSeq = lastEvent?.seq;
			throw new SessionForkError(`fork boundary ${boundary} does not exist in session "${sessionId}" (last seq: ${lastSeq ?? "none"})`, "INVALID_BOUNDARY");
		}
		const boundaryEvent = events[boundary];
		if (boundaryEvent === void 0 || boundaryEvent.seq !== boundary) throw new SessionForkError(`fork boundary ${boundary} does not match a contiguous event seq in session "${sessionId}"`, "INVALID_BOUNDARY");
		return boundary;
	}
	_resolveForkSource(source) {
		if (typeof source === "string") {
			const session = this.get(source);
			if (session === void 0) throw new SessionForkError(`session "${source}" not found`, "SESSION_NOT_FOUND");
			return session;
		}
		const live = this.get(source.id);
		if (live === void 0) throw new SessionForkError(`session "${source.id}" not found`, "SESSION_NOT_FOUND");
		if (live !== source) throw new SessionForkError(`session "${source.id}" is not the live store instance`, "SESSION_NOT_LIVE");
		return source;
	}
};
//#endregion
export { Session, SessionPreparation, SessionStore, SessionStore as default, appendPluginRecord, canonicalHeader, foldSurface, headerEquals, pluginRecordOf, validateSessionLog };
