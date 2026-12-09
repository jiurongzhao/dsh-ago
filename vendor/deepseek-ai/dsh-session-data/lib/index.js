import { Service } from "@deepseek-ai/cordis";
import { SessionForkError, SessionLogOffset, SessionSeq, buildForkSeed, buildSessionHeader, needsInheritedSeedMarker } from "@deepseek-ai/dsh-session";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { deepFreeze } from "@deepseek-ai/dsh-util-values";
//#region lib/types/data.js
/**
* Session data: one Session's header, inherited cut, and event log, and the
* service that creates and opens it.
* @module @deepseek-ai/dsh-session-data
*/
/** `HarnessError` code with which a read open rejects a stored log that fails Session validation; `cause` is the validation error. */
const SESSION_DATA_CORRUPT = "SESSION_DATA_CORRUPT";
/** `HarnessError` code with which read-only Session data rejects `append`. */
const SESSION_DATA_READONLY = "SESSION_DATA_READONLY";
/**
* `HarnessError` code session data rejects a fork with when no `sessionData`
* service backs it: the core array data, or service-backed data whose context
* lacks the service.
*/
const SESSION_DATA_SERVICE_UNAVAILABLE = "SESSION_DATA_SERVICE_UNAVAILABLE";
/**
* Compute the child of {@link ReadonlySessionData.fork} from the source data:
* validate the fork point, build the seeded child header and the child log
* (`buildForkSeed`), and the parent source whose shared prefix ends at
* `at + 1`, or at `source.persistedEventCount` when that is smaller.
* @param source - fork source data.
* @param childId - identity of the new child Session.
* @param options - fork point and child header fields.
* @returns what the `sessionData` service creates the child from.
* @throws {@link SessionForkError} with code `INVALID_BOUNDARY` when `at` is not an event of `source`.
*/
function buildForkCreation(source, childId, options) {
	const { at, meta } = options;
	const events = source.snapshotEvents();
	if (at >= events.length) throw new SessionForkError(`fork boundary ${at} does not exist in session "${source.header.id}" (last seq: ${events.at(-1)?.seq ?? "none"})`, "INVALID_BOUNDARY");
	if (events[at]?.seq !== at) throw new SessionForkError(`fork boundary ${at} does not match a contiguous event seq in session "${source.header.id}"`, "INVALID_BOUNDARY");
	const endSeq = SessionLogOffset(Math.min(at + 1, source.persistedEventCount ?? at + 1));
	return {
		header: buildSessionHeader(childId, {
			...meta,
			isSeeded: true
		}),
		options: {
			seed: buildForkSeed(events, at),
			inheritedEventCount: SessionLogOffset(at + 1),
			parentSource: {
				sessionId: source.header.id,
				endSeq
			}
		}
	};
}
/** Service (`ctx.sessionData`) that creates and opens {@link SessionData}. */
var SessionDataService = class extends Service {
	constructor(ctx) {
		super(ctx, "sessionData");
	}
};
//#endregion
//#region lib/types/data-array.js
/**
* Array-backed Session data and its read-only forwarding view.
* @module @deepseek-ai/dsh-session-data/data-array
*/
/**
* Array-backed Session data holding all array behavior. The `writable` flag
* alone separates read-only instances (this class) from {@link ArraySessionData}.
* `flush` and `close` do nothing.
*/
var ReadonlyArraySessionData = class {
	header;
	inheritedEventCount;
	/** Accepted events; `append` grows them only on writable instances. */
	events;
	/** Cached immutable full snapshot, reused until the next append. */
	eventsSnapshot;
	view;
	/** Incremental state evaluations by definition object: the state and how many events it reflects. */
	folds = /* @__PURE__ */ new WeakMap();
	/**
	* @param log - log from `checkSessionLog`; the data takes ownership of `log.events`.
	*/
	constructor(log) {
		this.header = log.header;
		this.inheritedEventCount = log.inheritedEventCount;
		this.events = log.events;
	}
	get seq() {
		return SessionLogOffset(this.events.length);
	}
	get isEmpty() {
		return this.events.length === 0;
	}
	eventAt(seq) {
		return this.events[seq];
	}
	snapshotEvents(fromSeq = SessionLogOffset(0), toSeqExclusive = this.seq) {
		if (fromSeq === 0 && toSeqExclusive === this.events.length) {
			this.eventsSnapshot ??= Object.freeze([...this.events]);
			return this.eventsSnapshot;
		}
		return Object.freeze(this.events.slice(fromSeq, toSeqExclusive));
	}
	readEvents(fromSeq = SessionLogOffset(0), toSeqExclusive = this.seq) {
		return Promise.resolve(this.snapshotEvents(fromSeq, toSeqExclusive));
	}
	/**
	* Return this data's read-only view: a read-only instance itself, otherwise one cached forwarding view.
	* @returns the same object on every call.
	*/
	readonlyView() {
		if (!this.writable) return this;
		return this.view ??= new ReadonlySessionDataView(this);
	}
	evaluateState(definition) {
		const fold = this.folds.get(definition) ?? {
			state: definition.init(this.header, this.inheritedEventCount),
			seq: 0
		};
		let state = fold.state;
		for (let seq = fold.seq; seq < this.events.length; seq++) state = definition.apply(state, this.events[seq]);
		this.folds.set(definition, {
			state,
			seq: this.events.length
		});
		return state;
	}
	fork(_childId, _options) {
		return Promise.reject(new HarnessError(`session "${this.header.id}" data is not backed by a session data service; forking is unavailable`, SESSION_DATA_SERVICE_UNAVAILABLE));
	}
	/** Whether this instance accepts `append`; writable subclasses override it to return true. */
	get writable() {
		return false;
	}
	/**
	* Add committed events to the in-memory log; see {@link SessionData.append}.
	* @param events - validated, deeply frozen events at the next sequence numbers.
	* @throws `HarnessError` with code {@link SESSION_DATA_READONLY} on a read-only instance.
	*/
	append(events) {
		if (!this.writable) throw new HarnessError(`session "${this.header.id}" data is read-only`, SESSION_DATA_READONLY);
		for (const event of events) this.events.push(event);
		this.eventsSnapshot = void 0;
	}
	/** Do nothing: array data owns no write handle; see {@link SessionData.flush}. */
	flush() {
		return Promise.resolve();
	}
	/** Do nothing: array data owns no write handle; see {@link SessionData.close}. */
	close() {
		return Promise.resolve();
	}
};
/** View that forwards every read to its source data. */
var ReadonlySessionDataView = class {
	source;
	constructor(source) {
		this.source = source;
	}
	get header() {
		return this.source.header;
	}
	get inheritedEventCount() {
		return this.source.inheritedEventCount;
	}
	get seq() {
		return this.source.seq;
	}
	get isEmpty() {
		return this.source.isEmpty;
	}
	readEvents(fromSeq, toSeqExclusive) {
		return this.source.readEvents(fromSeq, toSeqExclusive);
	}
	eventAt(seq) {
		return this.source.eventAt(seq);
	}
	snapshotEvents(fromSeq, toSeqExclusive) {
		return this.source.snapshotEvents(fromSeq, toSeqExclusive);
	}
	evaluateState(definition) {
		return this.source.evaluateState(definition);
	}
	fork(childId, options) {
		return this.source.fork(childId, options);
	}
};
/** Writable array-backed {@link SessionData} without a write handle: {@link ReadonlyArraySessionData} with its `writable` flag set. */
var ArraySessionData = class extends ReadonlyArraySessionData {
	get writable() {
		return true;
	}
};
/**
* Append the tagged inherited marker that constructing a fresh fork child would
* append, so storage can receive the complete child log before the Session exists.
* Does nothing for an unseeded header or when the event at the inherited cut is already that marker.
* @param log - log from `checkSessionLog`; `log.events` grows in place.
*/
function appendInheritedSeedMarker(log) {
	if (!needsInheritedSeedMarker(log.header, log.events, log.inheritedEventCount)) return;
	const marker = {
		type: "session/end-seed",
		seq: SessionSeq(log.events.length),
		time: Date.now(),
		data: { inherited: true }
	};
	log.events.push(deepFreeze(marker));
}
//#endregion
export { ArraySessionData, ReadonlyArraySessionData, SESSION_DATA_CORRUPT, SESSION_DATA_READONLY, SESSION_DATA_SERVICE_UNAVAILABLE, SessionDataService, appendInheritedSeedMarker, buildForkCreation };
