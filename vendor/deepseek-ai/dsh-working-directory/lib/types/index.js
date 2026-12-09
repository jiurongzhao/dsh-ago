/**
 * Session working directories, durable changes, and model context.
 * @module @deepseek-ai/dsh-working-directory
 */
import { isAbsolute } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { z as zod } from 'zod';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { WorkingDirectoryError } from "./error.js";
export { WorkingDirectoryError } from "./error.js";
/**
 * One owner for each Session's directory and its model-visible changes.
 *
 * A Session works in one directory. Relative paths resolve from it, and it is the workspace root that
 * the write boundary, file views, and discovery follow. Only Host operations move it, through {@link set}
 * or the recovery of {@link ensure}. The `working-directory/change` events of a log written while the
 * model could move the directory do not move it.
 */
export class WorkingDirectoryService extends Service {
    static inject = ['fs', 'sessionProjections', 'systemPrompt'];
    static Config = z.object({
        defaultDirectory: z.string(),
    });
    /** Absolute deployment fallback for Sessions with no recorded original directory. */
    defaultDirectory;
    pending = new WeakMap();
    operations = new Set();
    lifecycle = new AbortController();
    workingDirectoryProjectionHandle;
    constructor(ctx, config) {
        super(ctx, 'workingDirectory');
        const directory = config.defaultDirectory ?? process.cwd();
        if (!isAbsolute(directory))
            throw new Error('working-directory: defaultDirectory must be absolute');
        this.defaultDirectory = directory;
    }
    async [Service.init]() {
        const ctx = this.ctx;
        const directorySchema = zod.string().min(1).refine(isAbsolute).nullable();
        this.workingDirectoryProjectionHandle = await ctx.sessionProjections.register({
            key: 'workingDirectory',
            stateVersion: 3,
            stateSchema: directorySchema,
            init: header => header.cwd ?? null,
            apply: (state, event) => event.type === 'workspace-root/change' ? event.data.cwd : state,
            wire: { viewSchema: directorySchema, view: state => state },
        });
        ctx.systemPrompt.context({
            name: 'working-directory:current',
            order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
            required: true,
            interpolate: false,
            text: context => context.agent === undefined ? '' : this.contextText(context.agent.session),
        });
        ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
            if (context.agent === undefined)
                return next();
            await this.ensure(context.agent, context.signal);
            const assembly = await next();
            this.lifecycle.signal.throwIfAborted();
            const text = this.contextText(context.agent.session);
            const contribution = assembly.contexts.find(entry => entry.name === 'working-directory:current');
            if (contribution === undefined)
                assembly.contexts.unshift({ name: 'working-directory:current', text, interpolate: false });
            else {
                contribution.text = text;
                contribution.interpolate = false;
            }
            return assembly;
        }, { prepend: true });
        ctx.effect(() => async () => {
            this.lifecycle.abort(new WorkingDirectoryError('working-directory service disposed', 'WORKING_DIRECTORY_UNAVAILABLE'));
            await Promise.allSettled(this.operations);
        });
    }
    /**
     * Read the committed directory without filesystem I/O: where relative paths resolve, and the workspace
     * root of everything that follows the Session's checkout.
     * @param session - Session whose directory is requested.
     * @returns the directory of the last Host move, the original project before any, or the deployment
     * default when none is recorded.
     */
    get(session) {
        return this.workingDirectoryProjectionHandle.stateOf(session) ?? this.defaultDirectory;
    }
    /**
     * Validate the current directory and restore the original project when it disappeared.
     * @param agent - live or unpublished Agent owning the Session.
     * @param signal - cancellation for filesystem inspection.
     * @returns the existing directory; recovery is committed before fulfillment. A notice failure is
     * warned without reverting the committed state.
     * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_UNAVAILABLE` when the original project is also
     *   unavailable or the service is disposed, or the rejection of a `working-directory/access` listener.
     */
    ensure(agent, signal) {
        return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path: null, signal: control }, async () => {
            const current = this.get(agent.session);
            const target = await this.ctx.fs.resolve(current, { signal: control });
            const info = await this.ctx.fs.stat(target, control);
            control.throwIfAborted();
            agent.ctx.fiber.assertActive();
            if (info?.type === 'directory') {
                if (this.workingDirectoryProjectionHandle.stateOf(agent.session) === null) {
                    agent.session.append('workspace-root/change', { cwd: current });
                }
                return current;
            }
            const original = agent.session.header.cwd ?? this.defaultDirectory;
            const restored = await this.directory(original, original, control, () => new WorkingDirectoryError(`working-directory: directory does not exist: ${JSON.stringify(original)}; the current working directory ${JSON.stringify(current)} is also unavailable`, 'WORKING_DIRECTORY_UNAVAILABLE'));
            this.commit(agent, restored, true, control);
            return restored;
        }));
    }
    /**
     * Move one Session's directory to `path`. Existing processes keep their directories. Callers are
     * Host operations that chose the directory; a model-supplied path would move the workspace-write
     * boundary with it.
     * @param agent - live or unpublished Agent owning the Session.
     * @param path - absolute path or a path relative to its current directory.
     * @param signal - cancellation before the durable change.
     * @returns the canonical absolute directory, committed before fulfillment.
     * A notice failure is warned; the next request still receives the committed directory.
     * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_INVALID` for an empty path and
     *   `WORKING_DIRECTORY_NOT_FOUND` when the path is not an existing directory, or the rejection of a
     *   `working-directory/access` listener.
     */
    set(agent, path, signal) {
        return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path, signal: control }, async () => {
            if (path.length === 0)
                throw new WorkingDirectoryError('working-directory: path must not be empty', 'WORKING_DIRECTORY_INVALID');
            const directory = await this.directory(path, this.get(agent.session), control);
            this.commit(agent, directory, false, control);
            return directory;
        }));
    }
    contextText(session) {
        return `Current working directory: ${JSON.stringify(this.get(session))}.`;
    }
    async directory(path, cwd, signal, missing = () => new WorkingDirectoryError(`working-directory: directory does not exist: ${JSON.stringify(path)}`, 'WORKING_DIRECTORY_NOT_FOUND')) {
        const target = await this.ctx.fs.resolve(path, { cwd, signal });
        const info = await this.ctx.fs.stat(target, signal);
        signal.throwIfAborted();
        if (info?.type !== 'directory')
            throw missing();
        return this.ctx.fs.processPath(target);
    }
    commit(agent, directory, recovered, signal) {
        signal.throwIfAborted();
        agent.ctx.fiber.assertActive();
        const previous = this.get(agent.session);
        if (previous === directory)
            return;
        agent.session.append('workspace-root/change', { cwd: directory });
        const notice = createUserMessage({
            content: [{
                    type: 'text',
                    text: recovered
                        ? `The working directory ${JSON.stringify(previous)} is unavailable. The working directory is now ${JSON.stringify(directory)}.`
                        : `The working directory changed from ${JSON.stringify(previous)} to ${JSON.stringify(directory)}.`,
                }],
            source: { kind: 'working-directory' },
        });
        try {
            agent.inject(notice);
        }
        catch (error) {
            this.ctx.logger.warn(`working-directory: committed ${JSON.stringify(directory)}, but could not queue its notice: ${String(error)}`);
        }
    }
    serialize(agent, signal, action) {
        const session = agent.session;
        const control = signal === undefined
            ? this.lifecycle.signal
            : AbortSignal.any([this.lifecycle.signal, signal]);
        const operation = (this.pending.get(session) ?? Promise.resolve()).then(() => {
            control.throwIfAborted();
            agent.ctx.fiber.assertActive();
            return action(control);
        });
        const settled = operation.finally(() => this.operations.delete(settled));
        this.operations.add(settled);
        this.pending.set(session, settled.then(() => { }, () => { }));
        return settled;
    }
}
export default WorkingDirectoryService;
//# sourceMappingURL=index.js.map