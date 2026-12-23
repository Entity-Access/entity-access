/* eslint-disable no-console */
import { randomBytes } from "crypto";
import EntityAccessError from "../common/EntityAccessError.js";
import { IClassOf } from "../decorators/IClassOf.js";
import Inject, { ServiceProvider, injectServiceKeysSymbol } from "../di/di.js";
import DateTime from "../types/DateTime.js";
import type Workflow from "./Workflow.js";
import { ActivitySuspendedError } from "./ActivitySuspendedError.js";
import { IWorkflowSchema, WorkflowRegistry } from "./WorkflowRegistry.js";
import crypto from "crypto";
import TimeSpan from "../types/TimeSpan.js";
import sleep from "../common/sleep.js";
import Waiter from "./Waiter.js";
import { WorkflowItem } from "./WorkflowDbContext.js";
import WorkflowStorage, { IWorkflowThrottleGroup } from "./WorkflowStorage.js";
import EALogger from "../common/EALogger.js";

export const runChildSymbol = Symbol("runChild");

async function  hash(text) {
    const sha256 = crypto.createHash("sha256");
    return sha256.update(text).digest("base64");
}

const newID = () => randomBytes(8).readBigUInt64BE().toString(36);

const align = (d: DateTime) => {
    let time = d.msSinceEpoch;
    time = Math.floor(time / 100) * 100;
    return new DateTime(time);
};

function bindStep(context: WorkflowContext, store: WorkflowItem, name: string, old: (... a: any[]) => any, unique = false) {
    return async function runStep(this: Workflow, ... a: any[]) {
        const input = JSON.stringify(a);
        const ts = unique ? "0" : Math.floor(this.currentTime.msSinceEpoch);
        const params = input.length < 150 ? input : await hash(input);
        const id = `${this.id}:${name}(${params},${ts})`;

        const clock = context.storage.clock;

        const timer = setTimeout(() => console.log(`${id} id not finish in 30 seconds`), 30000);


        const existing = await context.storage.getAny(id);
        if (existing) {
            if (existing.state === "failed" && existing.error) {
                context.log(`Invoke failed ${name}(${id}) with ${existing.error}, at ${DateTime.from(existing.updated).msSinceEpoch}`);
                clearTimeout(timer);
                throw new Error(existing.error);
            }
            if (existing.state === "done") {
                context.log(`Invoked ${name}(${id}) with ${existing.output}, at ${DateTime.from(existing.updated).msSinceEpoch}`);
                (this as any).currentTime = DateTime.from(existing.updated);
                const output = JSON.parse(existing.output);
                clearTimeout(timer);
                return output;
            }
        }

        context.log(`Invoke ${name}(${id})`);
        store.lastID = id;

        let ttl = TimeSpan.fromSeconds(0);

        const step: Partial<WorkflowItem> = {
            id,
            parentID: this.id,
            eta: this.eta,
            queued: this.eta,
            updated: this.eta,
            isWorkflow: false,
            name,
            input
        };

        // execute...
        let lastError: Error;
        let lastResult: any;

        if(name === "yield") {
            const maxTS = (a[0] as TimeSpan) ?? TimeSpan.fromSeconds(15);
            const eta = this.currentTime.add(maxTS);
            step.eta = eta;
            store.eta = eta;
            ttl = maxTS;

            // yield will only work next time...
            if(existing) {
                // time is up...
                lastResult = "";
                step.state = "done";
                step.updated = align(step.eta);
                (this as any).currentTime = step.updated;
            }

        } else if (name === "delay" || name === "waitForExternalEvent") {

            // first parameter is the ts
            const maxTS = a[0] as TimeSpan;
            const eta = this.currentTime.add(maxTS);
            step.eta = eta;
            store.eta = eta;
            ttl = maxTS;

            if (eta <= clock.utcNow) {
                // time is up...
                lastResult = "";
                step.state = "done";
                step.updated = align(step.eta);
                if (name === "waitForExternalEvent") {
                    lastResult = { name: void 0, result: void 0};
                }
                (this as any).currentTime = step.updated;
            }
        } else {
            try {

                const types = old[injectServiceKeysSymbol] as any[];
                if (types) {
                    for (let index = a.length; index < types.length; index++) {
                        const element = ServiceProvider.resolve(this, types[index]);
                        a.push(element);
                    }
                }
                lastResult = (await old.apply(this, a)) ?? 0;
                step.output = JSON.stringify(lastResult);
                step.state = "done";
                step.updated = align(clock.utcNow);
            } catch (error) {
                if (error instanceof ActivitySuspendedError) {
                    return;
                }
                lastError = error;
                step.error = error.stack ?? error.toString();
                step.state = "failed";
                step.updated = align(clock.utcNow);
            }
            (this as any).currentTime = step.updated;
        }
        await context.storage.save(step);
        clearTimeout(timer);
        if (lastError) {
            throw lastError;
        }
        if (step.state !== "done") {
            throw new ActivitySuspendedError(ttl);
        }
        return lastResult;
    };
}

export interface IWorkflowResult<T> {
    output: T;
    state: "done" | "failed" | "queued";
    error: string;
    extra?: string;
    updated?: DateTime;
    queued?: DateTime;
}

export interface IWorkflowQueueParameter {
    id?: string;
    throwIfExists?: boolean;
    eta?: DateTime;
    parentID?: string;
    parallelize?: boolean;
    taskGroup?: string;
    throttle?: IWorkflowThrottleGroup;
}

export interface IWorkflowStartParams {
    taskGroups?: string[];
    signal?: AbortSignal;
}

export default class WorkflowContext {

    private registry: Map<string, IWorkflowSchema> = new Map();

    private stats = {};

    constructor(
        @Inject
        public storage: WorkflowStorage
    ) {

    }

    public register(type: IClassOf<Workflow>) {
        this.registry.set(type.name, WorkflowRegistry.register(type, void 0));
    }

    public async start({
        taskGroups = ["default"],
        signal
    }: IWorkflowStartParams = {}) {
        setInterval(() => {
            const stats = JSON.stringify(this.stats);
            if (stats !== "{}") {
                console.log(stats);
            }
            this.stats = {};
        },5*60000);
        // get taskGroups...
        const set = new Set<string>(taskGroups);
        for(const g of this.registry.values()) {
            const groups = (g.type as any).taskGroups ?? [];
            const tg = (g.type as any).taskGroup;
            if (tg) {
                groups.push(tg);
            }
            for(const ag of groups) {
                set.add(ag);
            }
        }
        const all = Array.from(set);
        console.log(JSON.stringify({
            action: `Start Workflows`,
            params: all
        }));
        await Promise.all(all.map((tg) => this.startGroup(tg, signal)));
    }

    public async get<T = any>(c: IClassOf<Workflow<any, T>> | string, id?: string): Promise<IWorkflowResult<T>> {
        id ??= (c as string);
        const s = await this.storage.getWorkflow(id);
        if (s) {
            return {
                state: s.state,
                output: s.output ? JSON.parse(s.output): null,
                error: s.error,
                extra: s.extra,
                queued: s.queued,
                updated: s.updated
            };
        }
        return null;
    }

    public async queue<T>(
        type: IClassOf<Workflow<T>>,
        input: T,
        {
            id,
            throwIfExists,
            eta,
            parentID,
            taskGroup,
            parallelize,
            throttle
        }: IWorkflowQueueParameter = {}) {
        const clock = this.storage.clock;
        let tries = 1;
        if (id) {
            tries = 3;
        } else {
            id = `${type.name}-${newID()}-${Date.now().toString(36)}`;
            while(await this.storage.getWorkflow(id) !== null) {
                id = `${type.name}-${newID()}-${Date.now().toString(36)}`;
            }
        }

        if (id.length > 400) {
            throw new EntityAccessError(`ID cannot be more than 400 characters`);
        }

        const now = align(clock.utcNow);

        let queued = now;

        let throttleGroup = null;

        if (throttle) {
            const { deferSeconds, group } = throttle;
            if (deferSeconds) {
                const lw = await this.storage.getLastEta(throttle);
                if (lw) {
                    return lw.id;
                }
                eta = DateTime.now.addSeconds(deferSeconds);
                queued = eta;
                throttleGroup = group;
            } else {
                eta = await this.storage.getNextEta(throttle);
                queued = eta;
                throttleGroup = group;
            }
        }

        // this will ensure even empty workflow !!
        const schema = WorkflowRegistry.register(type, void 0);


        let lastError = null;
        while(tries--) {
            try {

                const r = await this.storage.getWorkflow(id);
                if (r) {
                    if (throwIfExists) {
                        throw new EntityAccessError(`Workflow with ID ${id} already exists`);
                    }
                    return id;
                }

                eta ??= now;
                taskGroup ??= (type as any).taskGroup ?? "default";
                parallelize ??= (type as any).parallelize ?? false;
                await this.storage.save({
                    id,
                    taskGroup,
                    throttleGroup,
                    name: schema.name,
                    input: JSON.stringify(input),
                    isWorkflow: true,
                    parallelize,
                    queued,
                    updated: now,
                    parentID,
                    eta
                });

                if(eta < clock.utcNow) {
                    Waiter.releaseAll();
                }
            } catch (error) {
                lastError = error;
            }
        }

        if (lastError) {
            throw lastError;
        }

        return id;
    }

    public async raiseEvent(id: string, {
        name,
        result,
        throwIfNotWaiting = false
    }: { name: string, result?: string, throwIfNotWaiting?: boolean}) {
        const parent = await this.storage.getWorkflow(id);
        if(!parent?.lastID) {
            if (throwIfNotWaiting) {
                throw new Error(`Workflow ${id} is not waiting for any events`);
            }
            return;
        }
        const w = await this.storage.getAny(parent.lastID);
        if (w.state === "failed" || w.state === "done") {
            return;
        }
        w.output = JSON.stringify({ name, result });
        w.state = "done";
        w.updated = align(this.storage.clock.utcNow);
        // set eta of parent...
        await this.storage.save(w);
        parent.lockTTL = null;
        parent.lockToken = null;
        parent.eta = w.updated;
        parent.updated = w.updated;
        await this.storage.save(parent);
        Waiter.releaseAll();
    }

    public log ( ... a: any[]) {
        // console.log(... a);
    }

    public getPendingCount({ taskGroup = void 0} = { }) {
        return this.storage.getPendingWorkflowCount({ taskGroup });
    }

    public async processQueueOnce({ taskGroup = "default", signal = void 0 as AbortSignal } = {}) {
        const pending = await this.storage.dequeue(taskGroup, signal);
        // run...
        for (const iterator of pending) {
            try {
                using _l = iterator;
                await this.run(iterator.item, iterator.signal);
            } catch (error) {
                EALogger.error(error);
            }
        }

        return pending.length;
    }

    async runChild(w: Workflow, type, input, throttle?: IWorkflowThrottleGroup, taskGroup?: string) {

        // there might still be some workflows pending
        // this will ensure even empty workflow !!
        const schema = WorkflowRegistry.register(type, void 0);

        const inputID = JSON.stringify(input);

        let id = w.id + `-child(${schema.name},${inputID})`;
        if (id.length >= 200) {
            id = w.id + `-child(${schema.name},${await hash(inputID)})`;
        }

        const result = await this.storage.getWorkflow(id);
        if (result) {
            const { state } = result;
            if (state === "done") {
                return JSON.parse(result.output);
            }
            if (state === "failed") {
                throw new Error(result.error);
            }
            throw new ActivitySuspendedError();
        }

        await this.queue(type, input, { id, parentID: w.id, throttle, taskGroup });
        throw new ActivitySuspendedError();
    }

    private async startGroup(taskGroup, signal) {

        while(!signal?.aborted) {
            try {
                const total = await this.processQueueOnce({ taskGroup, signal });
                if (total > 0) {
                    // do not wait till we have zero messages to process
                    this.stats[taskGroup] = total + (this.stats[taskGroup] ?? 0);
                    continue;
                }
            } catch (error) {
                EALogger.error(error);
            }
            using ws = Waiter.create();
            await sleep(15000, ws.signal);
        }
    }

    private async run(workflow: WorkflowItem, signal: AbortSignal) {

        const clock = this.storage.clock;

        if (workflow.state === "failed" || workflow.state === "done") {
            if (workflow.eta <= clock.utcNow) {
                // time to delete...
                await this.storage.delete(workflow.id);
            }
            return;
        }

        using scope = ServiceProvider.from(this).createScope();

        this.log(`Run workflow ${workflow.id} -----------------------------------`);

        const schema = WorkflowRegistry.getByName(workflow.name);
        const { eta, id, queued } = workflow;
        const startTime = Date.now();
        const input = JSON.parse(workflow.input);
        const instance = new (schema.type)({ input, eta, id, currentTime: DateTime.from(queued) }, this);
        let timer = setInterval(() => {
            // @ts-expect-error protected
            const debugString = instance.toDebugString();
            console.log(JSON.stringify({
                action: "still-running",
                pid: process.pid,
                since: ((Date.now() - startTime)/1000).toFixed(2) + "s",
                debugString,
                id,
            }));
        }, 60000);
        for (const iterator of schema.activities) {
            instance[iterator] = bindStep(this, workflow, iterator, instance[iterator]);
        }
        for (const iterator of schema.uniqueActivities) {
            instance[iterator] = bindStep(this, workflow, iterator, instance[iterator], true);
        }
        // @ts-expect-error readonly
        instance.timer = timer;
        scope.add( schema.type, instance);
        try {
            const result = await instance.run();
            clearInterval(timer);
            timer = void 0;
            workflow.output = JSON.stringify(result ?? 0);
            workflow.state = "done";
            workflow.eta = clock.utcNow.add(instance.preserveTime);
            this.log(`Workflow ${workflow.id} finished successfully.`);
        } catch (error) {
            if (timer) {
                clearInterval(timer);
                timer = void 0;
            }
            if (error instanceof ActivitySuspendedError) {
                // this will update last id...
                workflow.eta = clock.utcNow.add(error.ttl);
                workflow.lockedTTL = null;
                workflow.lockToken = null;
                await this.storage.save(workflow);
                this.log(`Workflow ${workflow.id} suspended till ${workflow.eta?.toJSON()}`);
                return;
            }
            error = error.stack ?? error.toString();
            workflow.error = JSON.stringify(error);
            EALogger.error(error);
            workflow.state = "failed";
            workflow.eta = clock.utcNow.add(instance.failedPreserveTime);
            this.log(`Workflow ${workflow.id} failed ${workflow.error}`);
        }

        // in case of child workflow...
        // eta will be set to one year...
        if (workflow.parentID) {
            workflow.eta = clock.utcNow.addYears(1);
            // since we have finished.. we should
            // make parent's eta approach now sooner..
        }

        workflow.lockedTTL = null;
        workflow.lockToken = null;
        await this.storage.save(workflow);

        if (workflow.parentID) {
            const parent = await this.storage.getWorkflow(workflow.parentID);
            if (parent) {
                parent.lockTTL = null;
                parent.lockToken = null;
                parent.eta = clock.utcNow;
                await this.storage.save(parent);
            }
        }
        // workflow finished successfully...

    }
}
