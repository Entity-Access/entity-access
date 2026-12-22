import { IClassOf } from "../decorators/IClassOf.js";
import DateTime from "../types/DateTime.js";
import TimeSpan from "../types/TimeSpan.js";
import { ActivitySuspendedError } from "./ActivitySuspendedError.js";
import type WorkflowContext from "./WorkflowContext.js";
import { WorkflowRegistry } from "./WorkflowRegistry.js";
import type { IWorkflowThrottleGroup } from "./WorkflowStorage.js";


export function Activity(target, key) {
    WorkflowRegistry.register(target.constructor, key);
}

export function UniqueActivity(target, key) {
    WorkflowRegistry.register(target.constructor, key, true);
}


export default abstract class Workflow<TIn = any, TOut = any> {

    public static taskGroup = null;

    public static taskGroups = void 0 as string[];

    public static parallelize = false;

    /**
     * If specified, all workflows in same sequence
     * will executed sequentially in a single worker node
     */
    public readonly sequence: string;

    public readonly input: TIn;

    public readonly id: string;

    public readonly eta: DateTime;

    public readonly currentTime: DateTime;

    public preserveTime: TimeSpan = TimeSpan.fromMinutes(5);

    public failedPreserveTime: TimeSpan = TimeSpan.fromDays(1);

    public maxRunTime: TimeSpan = null;

    protected readonly timer: NodeJS.Timeout;

    constructor(
        {
            sequence,
            input,
            id,
            eta,
            currentTime
        }: {
            sequence: string,
            input: TIn,
            id: string,
            eta: DateTime,
            currentTime: DateTime
        },
        protected context: WorkflowContext
    ) {
        this.input = input;
        this.id = id;
        this.eta = eta;
        this.currentTime = currentTime;
        this.sequence = sequence;
    }

    public abstract run(): Promise<TOut>;

    protected async extra<T extends {[key: string]: any}>() {
        const extra = await this.context.storage.extra(this.id);
        return JSON.parse(extra || "{}") as T;
    }

    protected setExtra<T extends {[key: string]: any}>(item: T) {
        return this.context.storage.extra(this.id, item ? JSON.stringify(item ) : "{}");
    }

    protected delay(ts: TimeSpan) {
        return Promise.resolve("");
    }

    /**
     * This task will be stopped before calling next item.
     * After 15 seconds pause, this will begin again.
     * @param ts default yield time is 15 seconds
     * @returns 
     */
    protected yield(ts?: TimeSpan) {
        return Promise.resolve("");
    }

    protected waitForExternalEvent<T = any, TA extends string[] = string[]>(ts: TimeSpan, ... names: TA) {
        // do nothing...
        return Promise.resolve<{
            name: TA[number] | null | undefined,
            result: T
        }>({} as any);
    }

    protected async runChild<TChildIn, TChildOut>(type: IClassOf<Workflow<TChildIn, TChildOut>>, input: TChildIn, throttle?: IWorkflowThrottleGroup, taskGroup?: string): Promise<TChildOut> {
        return this.context.runChild(this, type, input, throttle, taskGroup);
    }

    protected async all<T extends readonly unknown[] | []>(values: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>{
        let suspended: ActivitySuspendedError;
        try {
            const r = await Promise.all(values.map(async (x) => {
                try {
                    return await x;
                } catch (error) {
                    if (error instanceof ActivitySuspendedError) {
                        suspended = error;
                    }
                    throw error;
                }
            }));
            return r as any;
        } catch (error) {
            if (suspended) {
                throw suspended;
            }
            throw error;
        }
    }

    protected toDebugString() {
        return "";
    }
}