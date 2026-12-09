import { HarnessError } from "@deepseek-ai/dsh-error";
import { SessionLogOffset, checkSessionLog, interruptedTurnClosers } from "@deepseek-ai/dsh-session";
import { ReadonlyArraySessionData, SESSION_DATA_CORRUPT, SESSION_DATA_SERVICE_UNAVAILABLE, SessionDataService, appendInheritedSeedMarker, buildForkCreation } from "@deepseek-ai/dsh-session-data";
import { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
import { validateSessionLog } from "@deepseek-ai/dsh-session-store";
//#region lib/types/data.js
/**
* Persisted Session data: every event stays in memory; writable data stores
* them through its persistence write handle when it owns one.
* @module @deepseek-ai/dsh-session-data-persisted/data
*/
/**
* Persisted data holding all persisted-data behavior: the creating service's
* context, an optional persistence write handle with its stored count, and
* `flush` and `close` serialized in call order (both do nothing without a
* handle). The inherited `writable` flag alone separates read-only from
* writable instances: this class is read-only and its `append` throws
* `HarnessError` with code `SESSION_DATA_READONLY`; the writable
* {@link PersistedSessionData} only overrides the flag. Capabilities that need
* services resolved from the context (fork) attach here.
* Opened for reading, it is a snapshot taken at open with `persistedEventCount`.
*/
var ReadonlyPersistedSessionData = class extends ReadonlyArraySessionData {
	/** Creating service context, whose isolation domain resolves services at call time. */
	ctx;
	/** Events read from storage, excluding in-memory interrupted-turn closers; only data opened for reading has it. */
	persistedEventCount;
	handle;
	storedCount;
	queue = Promise.resolve();
	closing;
	/**
	* @param log - validated log; the data takes ownership of `log.events`.
	* @param ctx - the creating service's context.
	* @param options.handle - owned write handle, released by {@link close}; omitted without a persistence backend or for reading.
	* @param options.storedCount - number of leading events the handle already stores.
	* @param options.persistedEventCount - events read from storage, excluding in-memory interrupted-turn closers; read opens always pass it.
	*/
	constructor(log, ctx, options = {}) {
		super(log);
		this.ctx = ctx;
		this.handle = options.handle;
		this.storedCount = options.storedCount ?? 0;
		if (options.persistedEventCount !== void 0) this.persistedEventCount = options.persistedEventCount;
	}
	/**
	* Append to the owned handle only the events it has not stored: the seed,
	* inherited or resume markers, and recovery closers buffered before the
	* Session enters the store. Live events committed after entry are stored by
	* the persistence backend's `session/event` listener through the same
	* handle, so flushing after entry can append that batch a second time.
	* Does nothing without a handle.
	* @returns a promise that settles after the buffered prefix reaches the handle.
	*/
	flush() {
		const handle = this.handle;
		if (handle === void 0) return Promise.resolve();
		return this.serial(async () => {
			const suffix = this.snapshotEvents(SessionLogOffset(this.storedCount));
			if (suffix.length > 0) await handle.append(suffix);
			this.storedCount += suffix.length;
		});
	}
	close() {
		const handle = this.handle;
		if (handle === void 0) return Promise.resolve();
		return this.closing ??= this.serial(() => handle.close());
	}
	/**
	* Create the fork child through the `sessionData` service of this context's domain.
	* @throws `HarnessError` with code `SESSION_DATA_SERVICE_UNAVAILABLE` when the domain has no `sessionData` service.
	*/
	async fork(childId, options) {
		const { header, options: creation } = buildForkCreation(this, childId, options);
		const service = this.ctx.get("sessionData");
		if (service === void 0) throw new HarnessError(`session "${this.header.id}" data cannot reach service "sessionData" in its context`, SESSION_DATA_SERVICE_UNAVAILABLE);
		return await service.create(header, creation);
	}
	/** Run `operation` after every earlier flush or close settles; a failure does not block later ones. */
	serial(operation) {
		const run = this.queue.then(operation);
		this.queue = run.then(() => void 0, () => void 0);
		return run;
	}
};
/** Writable persisted data: {@link ReadonlyPersistedSessionData} with its `writable` flag set. */
var PersistedSessionData = class extends ReadonlyPersistedSessionData {
	get writable() {
		return true;
	}
};
//#endregion
//#region lib/types/index.js
/**
* Persisted SessionData service (`ctx.sessionData`): Session events stay in
* memory and are stored through the session persistence backend resolved in
* the service's domain at each call.
* @module @deepseek-ai/dsh-session-data-persisted
*/
/** {@link SessionDataService} whose data stores events through `ctx.sessionPersistence` when it is mounted. */
var PersistedSessionDataService = class extends SessionDataService {
	async create(header, options = {}) {
		const { seed, inheritedEventCount, parentSource, signal } = options;
		const log = checkSessionLog(header.id, header, seed, inheritedEventCount, "snapshot");
		if (parentSource !== void 0) {
			appendInheritedSeedMarker(log);
			validateSessionLog(log.header, log.events, log.inheritedEventCount, "shared-frozen", this.ctx.get("sessions")?.messageProjections);
		}
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === void 0) return new PersistedSessionData(log, this.ctx);
		const handle = await persistence.create(log.header, {
			inheritedEventCount: log.inheritedEventCount,
			...parentSource === void 0 ? {} : { parentSource: {
				...parentSource,
				events: log.events
			} },
			...signal === void 0 ? {} : { signal }
		});
		return new PersistedSessionData(log, this.ctx, {
			handle,
			storedCount: parentSource === void 0 ? 0 : log.events.length
		});
	}
	open(id, options) {
		return options.mode === "write" ? this.openWrite(id, options.signal) : this.openRead(id, options.signal);
	}
	/** Open a stored Session through the persistence backend mounted in this service's domain; the caller owns the handle. */
	openHandle(id, access, signal) {
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === void 0) return Promise.reject(new SessionPersistenceNotFoundError(id));
		return persistence.open(id, access, signal === void 0 ? {} : { signal });
	}
	async openWrite(id, signal) {
		const handle = await this.openHandle(id, "write", signal);
		try {
			const read = await handle.read(0, void 0, signal === void 0 ? {} : { signal });
			signal?.throwIfAborted();
			const closers = interruptedTurnClosers(read.events);
			const log = checkSessionLog(id, structuredClone(handle.header), [...read.events, ...closers], handle.inheritedEventCount, read.eventState);
			if (closers.length > 0) await handle.append(closers);
			return new PersistedSessionData(log, this.ctx, {
				handle,
				storedCount: log.events.length
			});
		} catch (error) {
			await handle.close().catch((_closeError) => {});
			throw error;
		}
	}
	async openRead(id, signal) {
		const handle = await this.openHandle(id, "read", signal);
		let read;
		try {
			read = await handle.read(0, void 0, signal === void 0 ? void 0 : { signal });
		} catch (error) {
			try {
				await handle.close();
			} catch (_closeAfterReadFailed) {}
			throw error;
		}
		await handle.close();
		const stored = read.events;
		const events = [...stored, ...interruptedTurnClosers(stored)];
		let log;
		try {
			log = checkSessionLog(id, structuredClone(handle.header), events, handle.inheritedEventCount, read.eventState);
			validateSessionLog(log.header, log.events, log.inheritedEventCount, read.eventState, this.ctx.get("sessions")?.messageProjections);
		} catch (error) {
			throw new HarnessError(error instanceof Error ? error.message : "unknown error", SESSION_DATA_CORRUPT, { cause: error });
		}
		return new ReadonlyPersistedSessionData(log, this.ctx, { persistedEventCount: SessionLogOffset(stored.length) });
	}
};
//#endregion
export { PersistedSessionDataService, PersistedSessionDataService as default };
