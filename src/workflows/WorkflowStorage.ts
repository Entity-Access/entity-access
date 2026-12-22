/* eslint-disable no-console */
import { randomUUID } from "crypto";
import Inject, { RegisterSingleton } from "../di/di.js";
import { BaseDriver } from "../drivers/base/BaseDriver.js";
import DateTime from "../types/DateTime.js";
import WorkflowClock from "./WorkflowClock.js";
import { loadedFromDb, WorkflowDbContext, WorkflowItem } from "./WorkflowDbContext.js";
import WorkflowTask from "./WorkflowTask.js";
import Sql from "../sql/Sql.js";

export type IWorkflowThrottleGroup = {
    group: string;
    /**
     * Throttling based on defer, the workflow will be scheduled in future
     * only if current workflow in same throttle group is queued or running.
     */
    deferSeconds?: number;
    maxPerSecond?: never;
} | {
    group: string;
    deferSeconds?: never;
    /**
     * Throttled on based on maximum iterations per second.
     */
    maxPerSecond?: number;
};

@RegisterSingleton
export default class WorkflowStorage {

    // private lockQuery: RawQuery;

    constructor(
        @Inject
        private driver: BaseDriver,
        @Inject
        public readonly clock: WorkflowClock
    ) {

    }

    getPendingWorkflowCount({ taskGroup = void 0 } = { }) {
        const db = new WorkflowDbContext(this.driver);
        let q = db.workflows.where(void 0, (x, p) => x.isWorkflow === true
            && x.state === "queued"
        );
        if (taskGroup) {
            q = q.where({ taskGroup}, (x, p) => x.taskGroup === p.taskGroup);
        }
        return q.count();
    }

    async getLastEta(throttle: IWorkflowThrottleGroup) {
        const now = this.clock.utcNow;
        const db = new WorkflowDbContext(this.driver);
        const { group, deferSeconds } = throttle;
        const w = await db.workflows.where({ group, now }, (x, p) => x.throttleGroup === p.group
                && x.state !== "failed"
                && x.state !== "done"
                && x.isWorkflow === true
                && x.eta >= Sql.cast.asDateTime(p.now)
            )
            .orderByDescending(void 0, (x, p) => x.queued)
            .first();
        if (w) {
            w.eta = DateTime.from(w.eta).addSeconds(deferSeconds);
            await db.workflows.statements.update({ eta: w.eta }, { id: w.id });
        }
        return w;

    }

    async getNextEta(throttle: IWorkflowThrottleGroup) {

        const db = new WorkflowDbContext(this.driver);

        const last = await db.workflows.where(throttle, (x, p) => x.throttleGroup === p.group
            && x.isWorkflow === true)
            .orderByDescending(void 0, (x, p) => x.queued)
            .first();

        if (last) {
            if (throttle.maxPerSecond <= 0) {
                throttle.maxPerSecond = 1;
            }
            return DateTime.from(last.queued).addSeconds(1 / throttle.maxPerSecond);
        }

        return DateTime.now;
    }

    async getWorkflow(id: string) {
        const db = new WorkflowDbContext(this.driver);
        const r = await db.workflows.statements.select({}, { id, isWorkflow: true });
        if (r) {
            return {
                id,
                parentID: r.parentID,
                lockTTL: r.lockedTTL,
                lockToken: r.lockToken,
                updated: r.updated,
                eta: r.eta,
                queued: r.queued,
                parallelize: r.parallelize,
                state: r.state,
                output: r.output,
                error: r.error,
                lastID: r.lastID,
                taskGroup: r.taskGroup,
                extra: r.extra,
                [loadedFromDb]: true,
            };
        }
        return null;
    }


    async getAny(id: string) {
        const db = new WorkflowDbContext(this.driver);
        const r = await db.workflows.statements.select({}, { id });
        if (r) {
            return {
                id,
                parentID: r.parentID,
                lockTTL: r.lockedTTL,
                lockToken: r.lockToken,
                updated: r.updated,
                eta: r.eta,
                queued: r.queued,
                state: r.state,
                parallelize: r.parallelize,
                output: r.output,
                error: r.error,
                lastID: r.lastID,
                [loadedFromDb]: true
            };
        }
        return null;
    }

    async extra(id, text?) {
        const db = new WorkflowDbContext(this.driver);
        if (text) {
            // save..
            await db.workflows.statements.update({ extra: text }, { id });
            // await db.workflows.where({ id }, (x, p) => x.id === p.id)
            //     .update({ text}, (x, p) => ({ extra: p.text }));
            return text;
        }
        const item = await db.workflows.where({ id }, (x, p) => x.id === p.id)
            .select(void 0, (x, p) => ({ extra: x.extra}) ).first();
        return item?.extra;
}

    /**
     * Deletes given workflow and it's children
     * @param id id to delete
     * @returns true if all items are deleted
     */
    async delete(id) {
        const db = new WorkflowDbContext(this.driver);

        // if parent workflows exist
        // change eta to recent ones...
        const hasPendingChildren = await db.workflows.where({ id }, (x, p) => x.parentID === p.id && x.isWorkflow === true)
            .limit(1000)
            .update(void 0, (x, p) => ({
                eta: Sql.date.addMinutes(Sql.date.now(),-1)
            }));

        if (hasPendingChildren) {
            return;
        }

        await db.workflows.where({ id}, (x, p) => x.parentID === p.id)
            .limit(1000)
            .delete({ id }, (x, p) => x.parentID === p.id);

        if (await db.workflows.where({ id}, (x, p) => x.parentID === p.id).some()) {
            return;
        }

        await db.workflows.asQuery()
            .delete({ id}, (x, p) => x.id === p.id);

        return true;
    }

    async save(state: Partial<WorkflowItem>) {
        const db = new WorkflowDbContext(this.driver);
        state.state ||= "queued";
        state.updated ??= DateTime.now;
        state.taskGroup ||= "default";
        // await db.saveChanges();
        if(state[loadedFromDb]) {
            await db.workflows.statements.update(state);
        } else {
            await db.workflows.statements.upsert(state, void 0, { id: state.id });
        }
    }

    async dequeue(taskGroup: string, signal?: AbortSignal) {
        const db = new WorkflowDbContext(this.driver);
        const now = this.clock.utcNow;

        // if(!this.lockQuery) {

        //     const type = db.model.getEntityType(WorkflowItem);

        //     const px = Expression.parameter("x");
        //     const lockTokenField = type.getProperty("lockToken").field.columnName;
        //     const lockTTLField = type.getProperty("lockedTTL").field.columnName;

        //     const exp = UpdateStatement.create({
        //         table: type.fullyQualifiedName,
        //         set: [
        //             Expression.assign(
        //                 Expression.identifier(lockTokenField),
        //                 Expression.member(px, "lockToken")
        //             ),
        //             Expression.assign(
        //                 Expression.identifier(lockTTLField),
        //                 CallExpression.create({
        //                     callee: Expression.identifier("Sql.date.addSeconds"),
        //                     arguments: [CallExpression.create({
        //                         callee: Expression.identifier("Sql.date.now")
        //                     }),
        //                     NumberLiteral.create({ value: 15 })
        //                 ]
        //                 })
        //             )
        //         ],
        //         where: Expression.logicalAnd(Expression.equal(
        //             Expression.identifier("id"),
        //             Expression.member(px, "id")
        //         ), Expression.logicalOr(
        //             Expression.equal(
        //                 Expression.identifier(lockTTLField),
        //                 NullExpression.create({})
        //             ),
        //             Expression.lessOrEqual(
        //                 Expression.identifier(lockTTLField),
        //                 CallExpression.create({
        //                     callee: Expression.identifier("Sql.date.now")
        //                 })
        //             )
        //         ))
        //     });

        //     this.lockQuery = this.driver.compiler.compileToRawQuery(null, exp, px);
        // }

        // const q = this.lockQuery;

        const uuid = randomUUID();

        const items = await db.workflows
            .where({now, taskGroup}, (x, p) => x.eta <= p.now
                && ( x.lockedTTL === null
                    || x.lockedTTL <= Sql.date.now()
                )
                && x.isWorkflow === true
                && x.taskGroup === p.taskGroup)
            .orderBy((x) => x.eta)
            .thenBy((x) => x.priority)
            .limit(20)
            .withSignal(signal)
            .updateSelectSkipLocked({ uuid}, (x, p) => ({
                lockedTTL: Sql.date.addSeconds(Sql.date.now(),30),
                lockToken: p.uuid,
            }));
        const all = [] as WorkflowTask[];

        const parallelSet = new Set<string>();

        for (const item of items) {
            if (!item.lockToken) {
                continue;
            }
            if(item.parallelize) {
                if(parallelSet.has(item.name)) {
                    await db.workflows.withKeys({ id: item.id}).update({
                        lockedTTL: null,
                        lockToken: null
                    })
                    continue;
                }
                parallelSet.add(item.name);
            }
            all.push(new WorkflowTask(item, db));
        }
        return all;
    }

    async seed(version?) {
        const db = new WorkflowDbContext(this.driver);
        await db.connection.ensureDatabase();
        await db.connection.automaticMigrations(db).migrate({ log: null, version, name: "workflows" });
    }

}
