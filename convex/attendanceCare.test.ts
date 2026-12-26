import { convexTest } from "convex-test";
import { describe, it, expect } from "vitest";
import schema from "./schema";
import { api } from "./_generated/api";
import { reconcilePerson } from "./lib/attendanceWorkflow";
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stamp = "2026-08-01T10:00:00Z";
async function fixture() {
    const t = convexTest(schema, modules);
    const ids = await t.run(async ctx => {
        const person = await ctx.db.insert("people", { first_name: "Guest", last_name: "Fixture", member_status: "guest", created_at: stamp, updated_at: stamp });
        const leader = await ctx.db.insert("people", { first_name: "Leader", last_name: "Fixture", member_status: "leader", created_at: stamp, updated_at: stamp });
        await ctx.db.insert("crm_users", { external_auth_id: "https://fixture.example|owner", person_id: leader, role: "owner", status: "active", can_view_confidential: true, created_at: stamp, updated_at: stamp });
        return { person, leader };
    });
    const owner = t.withIdentity({ tokenIdentifier: "https://fixture.example|owner", issuer: "https://fixture.example", subject: "owner" });
    const service = (overrides = {}) => owner.mutation(api.services.record, { service_date: "2026-08-02", service_type: "sunday_service", total_attendance: 0, guests_count: 0, salvation_decisions: 0, tithers_count: 0, attendanceData: [], ...overrides });
    const commitment = (overrides = {}) => owner.mutation(api.crm.recordCommitment, { personId: ids.person, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-08-02", response: "yes", ...overrides });
    const care = (overrides = {}) => owner.mutation(api.visitations.create, { person_id: ids.person, visited_by_id: ids.leader, visit_date: "2026-08-02", interaction_type: "home_visit", outcome: "welcomed_encouraged", follow_up_required: true, follow_up_date: "2026-08-05", ...overrides });
    return { t, owner, ids, service, commitment, care };
}
const checkin = (person_id: any) => ({ person_id, first_timer: true, made_salvation_decision: false, gave_tithe: false });

describe("authoritative attendance transactions", () => {
    it("keeps a later closure through historical re-save, no-show and restored attendance", async () => {
        const { t, owner, ids, service, commitment, care } = await fixture();
        const promise = await commitment();
        const register = { total_attendance: 2, guests_count: 1, attendanceData: [checkin(ids.person)] };
        const saved = await service(register);
        const welcome = await t.run(ctx => ctx.db.query("follow_up_tasks").unique());
        expect(welcome).toMatchObject({ automation_key: "attendance_welcome", status: "open" });
        const visit = await care();
        await t.run(ctx => ctx.db.patch(ids.person, { pipeline_stage: "closed" }));
        for (const attended of [true, false, true]) {
            await service({ id: saved!._id, ...register, attendanceData: attended ? register.attendanceData : [] });
            const person = await t.run(ctx => ctx.db.get(ids.person));
            expect(person).toMatchObject({ pipeline_stage: "closed", promises_kept: Number(attended) });
            expect(person?.first_visit_date).toBe(attended ? "2026-08-02" : undefined);
            expect((await t.run(ctx => ctx.db.get(promise!._id)))?.resolution).toBe(attended ? "attended" : "no_show");
            expect((await t.run(ctx => ctx.db.get(welcome!._id)))?.status).toBe("cancelled");
            expect((await t.run(ctx => ctx.db.get(visit.next_task_id!)))?.status).toBe("open");
        }
        expect((await owner.query(api.crm.getContactProfile, { personId: ids.person })).tasks).toHaveLength(2);
    });

    it("records an old visit without creating a welcome after an explicit closure", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        await commitment();
        const { task } = await owner.mutation(api.crm.assignContact, { personId: ids.person, assignedLeaderId: ids.leader });
        await owner.mutation(api.crm.completeTask, {
            taskId: task!._id, outcome: "not_interested", closeContact: true, closeReason: "moved_away",
        });
        await service({ total_attendance: 1, guests_count: 1, attendanceData: [checkin(ids.person)] });
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({
            pipeline_stage: "closed", first_visit_date: "2026-08-02", promises_kept: 1,
        });
        expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toEqual([
            expect.objectContaining({ _id: task!._id, status: "completed" }),
        ]);
    });
    it("recovers a closure from an old attendance baseline until explicit reactivation", async () => {
        const { t, owner, ids, service } = await fixture();
        const register = { total_attendance: 1, guests_count: 1, attendanceData: [checkin(ids.person)] };
        const saved = await service(register);
        await t.run(async ctx => {
            const person = await ctx.db.get(ids.person);
            await ctx.db.patch(ids.person, {
                attendance_milestones: { ...person!.attendance_milestones, pipeline_stage: "closed" },
            });
        });
        await service({ id: saved!._id, ...register });
        expect((await t.run(ctx => ctx.db.get(ids.person)))?.pipeline_stage).toBe("closed");
        await owner.mutation(api.crm.reactivateContact, { personId: ids.person, assignedLeaderId: ids.leader });
        await service({ id: saved!._id, ...register });
        expect((await t.run(ctx => ctx.db.get(ids.person)))?.pipeline_stage).toBe("showed_up");
    });
    it("queries only the person's plans and refreshes covered Sundays after a date correction", async () => {
        const { t, ids } = await fixture();
        await t.run(async ctx => {
            const oldDay = "2026-08-02", newDay = "2026-08-09";
            await ctx.db.patch(ids.person, { member_status: "member" });
            const plan = { service_date: oldDay, status: "confirmed" as const, created_at: stamp, updated_at: stamp };
            const other = await ctx.db.insert("attendance_plans", { ...plan, person_id: ids.leader });
            const add = async (service_date: string) => {
                const service_id = await ctx.db.insert("services", { service_date, service_type: "sunday_service", created_at: stamp });
                await ctx.db.insert("attendance", { service_id, person_id: ids.person, created_at: stamp });
                return service_id;
            };
            const moved = await add(newDay), remaining = await add(oldDay);
            const existing = await ctx.db.insert("attendance_plans", { ...plan, person_id: ids.person, service_id: moved, notes: "Keep me" });
            const planReads: number[] = [];
            const db = new Proxy(ctx.db, {
                get(target, key) {
                    if (key !== "query") return Reflect.get(target, key);
                    return (table: string) => {
                        const query = target.query(table);
                        if (table !== "attendance_plans") return query;
                        return {
                            withIndex(name: string, range: any) {
                                expect(name).toBe("by_person_date");
                                return { async collect() {
                                    const rows = await query.withIndex(name, range).collect();
                                    expect(rows.every(row => row.person_id === ids.person)).toBe(true);
                                    planReads.push(rows.length);
                                    return rows;
                                } };
                            },
                        };
                    };
                },
            });
            await reconcilePerson({ ...ctx, db }, ids.person);
            expect(await ctx.db.get(existing)).toMatchObject({ service_date: newDay, notes: "Keep me", status: "attended" });
            expect(await ctx.db.get(other)).toMatchObject({ status: "confirmed", service_date: oldDay });
            const generated = (await ctx.db.query("attendance_plans").collect()).filter(p => p.generated_from_attendance);
            expect(generated).toMatchObject([{ service_id: remaining, service_date: oldDay }]);
            planReads.length = 0;
            await reconcilePerson({ ...ctx, db }, ids.person);
            expect(planReads).toEqual([2]);
        });
    });
    it("keeps one promise per day and clears ambiguous or absent attendance on a later correction", async () => {
        const { t, ids } = await fixture();
        await t.run(async ctx => {
            const day = "2026-08-02";
            const service = { service_type: "sunday_service", service_date: day, created_at: stamp };
            const service_id = await ctx.db.insert("services", service);
            await ctx.db.insert("attendance", { service_id, person_id: ids.person, created_at: stamp });
            const promise = (promised_date: string) => ctx.db.insert("follow_ups", {
                contact_id: ids.person, leader_id: ids.leader, follow_up_date: day, method: "call",
                outcome: "yes", promised_date, promise_fulfilled: true, created_at: stamp,
            });
            const first = await promise(day), second = await promise(day), absent = await promise("2026-08-09");
            await reconcilePerson(ctx, ids.person);
            expect((await ctx.db.get(ids.person))?.promises_kept).toBe(1);
            expect((await ctx.db.get(absent))?.promise_fulfilled).toBeUndefined();
            await ctx.db.insert("services", service);
            await reconcilePerson(ctx, ids.person);
            expect((await ctx.db.get(first))?.promise_fulfilled).toBeUndefined();
            expect((await ctx.db.get(second))?.promise_fulfilled).toBeUndefined();
            expect((await ctx.db.get(ids.person))?.promises_kept).toBe(0);
        });
    });
    it("checks in one person once and leaves another person's absence intact", async () => {
        const { t, ids, owner } = await fixture();
        const meetingId = await t.run(async ctx => {
            const meeting_id = await ctx.db.insert("meetings", { meeting_type: "bacenta", meeting_date: "2026-08-05", status: "completed", created_at: stamp });
            for (const person_id of [ids.person, ids.person, ids.leader]) {
                await ctx.db.insert("meeting_attendance", { person_id, meeting_id, status: "absent", created_at: stamp });
            }
            return meeting_id;
        });
        const result = await owner.mutation(api.meetings.addAttendee, { meetingId, personId: ids.person });
        expect(result).toMatchObject({ person_id: ids.person, status: "present" });
        const all = await t.run(ctx => ctx.db.query("meeting_attendance").collect());
        expect(all).toHaveLength(2);
        expect(all.find(r => r.person_id === ids.leader)?.status).toBe("absent");
    });
    it("retains separate evidence for each confirmed first visit across register edits", async () => {
        const { t, ids, service } = await fixture();
        const another = await t.run(ctx => ctx.db.insert("people", { first_name: "Another", last_name: "Fixture", member_status: "guest", created_at: stamp, updated_at: stamp }));
        const register = { total_attendance: 3, guests_count: 2, attendanceData: [ids.person, another].map(id => ({ ...checkin(id), explicit_first_visit: true })) };
        const saved = await service(register);
        const edited = await service({ ...register, id: saved!._id });
        expect(edited!.individuals).toHaveLength(2);
        expect(edited!.unnamed_attendance_count).toBe(1);
        const evidence = await t.run(ctx => ctx.db.query("attendance_visit_evidence").collect());
        expect(evidence.map(row => row.person_id).sort()).toEqual([ids.person, another].sort());
    });
    it("recognises a Sunday special service for follow-up and marks an outreach contact's first visit", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        await t.run(ctx => ctx.db.patch(ids.person, { member_status: "contact", contact_date: "2026-09-11", entry_point: "evangelism" }));
        const c = await commitment({ gatheringDate: "2026-09-13" });
        expect(await owner.query(api.crm.getGatheringChoices, { gatheringType: "sunday_service", gatheringDate: "2026-09-13" })).toEqual([]);
        const s = await service({ service_date: "2026-09-13", service_type: "special_service" });
        for (const gatheringType of ["sunday_service", "special_event"] as const) {
            expect(await owner.query(api.crm.getGatheringChoices, { gatheringType, gatheringDate: "2026-09-13" })).toEqual([expect.objectContaining({ serviceId: s!._id })]);
        }
        await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended", serviceId: s!._id });
        expect((await t.run(ctx => ctx.db.query("attendance").collect()))[0]).toMatchObject({ first_timer: true });
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({ member_status: "guest", first_visit_date: "2026-09-13", contact_date: "2026-09-11", promises_kept: 1 });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "attended", service_id: s!._id });
        // A special event on another weekday must not fulfil a Sunday invitation.
        await service({ service_date: "2026-09-12", service_type: "special_service" });
        expect(await owner.query(api.crm.getGatheringChoices, { gatheringType: "sunday_service", gatheringDate: "2026-09-12" })).toEqual([]);
    });
    it("derives the first-timer flag when an existing outreach contact is checked into a service", async () => {
        const { t, ids, service } = await fixture();
        await t.run(ctx => ctx.db.patch(ids.person, { member_status: "contact", contact_date: "2026-09-11" }));
        await service({ service_date: "2026-09-13", service_type: "special_service", total_attendance: 1, guests_count: 1, attendanceData: [{ ...checkin(ids.person), first_timer: false }] });
        expect((await t.run(ctx => ctx.db.query("attendance").collect()))[0].first_timer).toBe(true);
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({ member_status: "guest", first_visit_date: "2026-09-13" });
    });
    it("reconciles member plans and removes Sunday links when a special service is deleted", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        await t.run(ctx => ctx.db.patch(ids.person, { member_status: "member" }));
        const c = await commitment({ gatheringDate: "2026-09-13" });
        const plan = await owner.mutation(api.crm.setAttendancePlan, { personId: ids.person, leaderId: ids.leader, serviceDate: "2026-09-13", status: "confirmed" });
        const s = await service({ service_date: "2026-09-13", service_type: "special_service" });
        await owner.mutation(api.crm.setAttendancePlan, { personId: ids.person, leaderId: ids.leader, serviceDate: "2026-09-13", status: "attended", serviceId: s!._id });
        expect(await t.run(ctx => ctx.db.get(plan!._id))).toMatchObject({ status: "attended", service_id: s!._id });
        await owner.mutation(api.services.remove, { id: s!._id });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "cancelled" });
        expect(await t.run(ctx => ctx.db.get(plan!._id))).toBeNull();
    });
    it("cancels an accidental confirmation without creating a no-show or attendance", async () => {
        const { t, owner, commitment } = await fixture();
        const c = await commitment();
        await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "cancelled", note: "Confirmed by mistake" });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "cancelled", resolution_note: "Confirmed by mistake" });
        expect(await t.run(ctx => ctx.db.query("attendance").collect())).toEqual([]);
    });
    it("service and CRM paths produce the same attendance, milestone and exactly-once commitment outcome", async () => {
        for (const path of ["service", "crm"]) {
            const { owner, ids, service, commitment, t } = await fixture();
            const c = await commitment();
            const s = await service();
            if (path === "service") await service({ id: s!._id, total_attendance: 1, guests_count: 1, attendanceData: [checkin(ids.person), checkin(ids.person)] });
            else await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended" });
            await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended" });
            expect(await t.run(ctx => ctx.db.query("attendance").collect())).toHaveLength(1);
            const person = await t.run(ctx => ctx.db.get(ids.person));
            expect(person).toMatchObject({ first_visit_date: "2026-08-02", promises_kept: 1, pipeline_stage: "showed_up" });
            expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "attended", service_id: s!._id });
            expect((await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).filter(t => t.automation_key === "attendance_welcome")).toHaveLength(1);
        }
    });
    it("protects a CRM check-in from a stale service edit and allows a reviewed correction", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        const c = await commitment();
        const id = (await service())!._id;
        const draft = await owner.query(api.services.getForEdit, { id });
        await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended" });
        await expect(service({ id, total_attendance: 5, attendanceData: draft.attendanceData,
            expectedRegisterVersion: draft.version })).rejects.toThrow(/Cancel and reopen/);
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "attended", service_id: id });
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({ first_visit_date: "2026-08-02" });
        expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ total_attendance: 1, unnamed_attendance_count: 0 });
        const fresh = await owner.query(api.services.getForEdit, { id });
        expect(fresh.attendanceData).toMatchObject([{ person_id: ids.person }]);
        const corrected = await service({ id, expectedRegisterVersion: fresh.version, total_attendance: 5 });
        expect(corrected).toMatchObject({ total_attendance: 5, unnamed_attendance_count: 5, individuals: [] });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "no_show" });
    });
    it("rejects a newly selected merged profile even when the service version is current, then accepts the retained profile", async () => {
        const { t, owner, ids, service } = await fixture();
        const sourceId = (await owner.mutation(api.people.create, { first_name: "Duplicate", member_status: "guest" }))!._id;
        const targetId = ids.person;
        const leader = { ...checkin(ids.leader), first_timer: false };
        const id = (await service({ total_attendance: 3, guests_count: 1, attendanceData: [leader] }))!._id;
        const draft = await owner.query(api.services.getForEdit, { id });
        const { sourceUpdatedAt, targetUpdatedAt } = await owner.query(api.people.getMergePreview, { sourceId, targetId });
        await owner.mutation(api.people.mergeReviewed, { sourceId, targetId, sourceUpdatedAt, targetUpdatedAt });
        expect((await owner.query(api.services.getForEdit, { id })).version).toBe(draft.version);

        const snapshot = () => t.run(async ctx => ({
            service: await ctx.db.get(id),
            attendance: await ctx.db.query("attendance").collect(),
            evidence: await ctx.db.query("attendance_visit_evidence").collect(),
            source: await ctx.db.get(sourceId),
        }));
        const before = await snapshot();
        const edit = { id, total_attendance: 4, guests_count: 1, tithers_count: 1, location: "New venue" };
        const changedLeader = { ...leader, gave_tithe: true };
        const attendanceData = [changedLeader, { ...checkin(sourceId), explicit_first_visit: true }];
        await expect(service({ ...edit, expectedRegisterVersion: draft.version, attendanceData }))
            .rejects.toThrow(/Duplicate was merged.*Attendance.*select the current one/);
        await expect(service({ ...edit, attendanceData })).rejects.toThrow(/merged/i);
        await expect(owner.mutation(api.attendance.syncAttendance, {
            serviceId: id, attendanceData: [checkin(sourceId)],
        })).rejects.toThrow(/merged/i);
        expect(await snapshot()).toEqual(before);

        await service({ ...edit, expectedRegisterVersion: draft.version, attendanceData: [changedLeader, checkin(targetId)] });
        const saved = await owner.query(api.services.getForEdit, { id });
        expect(saved.attendanceData).toHaveLength(2);
        expect(saved.attendanceData).toEqual(expect.arrayContaining([
            expect.objectContaining({ person_id: ids.leader, gave_tithe: true }),
            expect.objectContaining({ person_id: targetId }),
        ]));
    });
    it("rejects a merged profile on service creation or resubmission of a legacy row, but allows its removal", async () => {
        const { t, owner, ids, service } = await fixture();
        const sourceId = await t.run(ctx => ctx.db.insert("people", {
            first_name: "Duplicate", last_name: "", member_status: "archived", merged_into_id: ids.leader,
            created_at: stamp, updated_at: stamp,
        }));
        const data = { total_attendance: 1, guests_count: 1, attendanceData: [checkin(sourceId)] };
        await expect(service(data)).rejects.toThrow(/merged/i);
        expect(await t.run(ctx => ctx.db.query("services").collect())).toHaveLength(0);
        const dataWithoutDuplicate = { ...data, attendanceData: [checkin(ids.person)] };
        const id = (await service(dataWithoutDuplicate))!._id;
        await t.run(async ctx => {
            await ctx.db.patch(ids.person, { member_status: "archived" });
            await ctx.db.insert("attendance", { service_id: id, person_id: sourceId, created_at: stamp });
        });
        await expect(service({ id, ...data })).rejects.toThrow(/merged/i);
        // An ordinary archived attendee can still be retained on a historical register.
        await service({ id, ...dataWithoutDuplicate });
        expect(await t.run(ctx => ctx.db.query("attendance").collect())).toMatchObject([{ person_id: ids.person }]);
    });
    it("guards saved headcounts independently of named rows and rejects a delayed edit retry", async () => {
        const { owner, service } = await fixture();
        const id = (await service({ request_id: "create", total_attendance: 7 }))!._id;
        const draft = await owner.query(api.services.getForEdit, { id });
        const edit = { id, expectedRegisterVersion: draft.version, total_attendance: 9, guests_count: 2 };
        await service(edit);
        const latest = await owner.query(api.services.getForEdit, { id });
        await service({ id, expectedRegisterVersion: latest.version, total_attendance: 10, guests_count: 2 });
        await expect(service(edit)).rejects.toThrow(/service changed/);
        expect(await service({ request_id: "create" })).toMatchObject({
            _id: id, total_attendance: 10, unnamed_attendance_count: 10, guests_count: 2, unnamed_guests_count: 2,
        });
    });
    it("detects changed per-person flags even when every aggregate and attendee stays the same", async () => {
        const { owner, ids, service } = await fixture();
        const totals = { total_attendance: 2, guests_count: 1, tithers_count: 1 };
        const guest = checkin(ids.person);
        const leader = { ...checkin(ids.leader), first_timer: false };
        const id = (await service({ ...totals, attendanceData: [{ ...guest, gave_tithe: true }, leader] }))!._id;
        const draft = await owner.query(api.services.getForEdit, { id });
        await service({ id, ...totals, attendanceData: [guest, { ...leader, gave_tithe: true }] });
        await expect(service({ id, ...totals, expectedRegisterVersion: draft.version,
            attendanceData: draft.attendanceData })).rejects.toThrow(/service changed/);
        const fresh = await owner.query(api.services.getForEdit, { id });
        expect(fresh.attendanceData).toContainEqual(expect.objectContaining({ person_id: ids.leader, gave_tithe: true }));
        expect(fresh.version).toMatch(/^[a-f0-9]{64}$/);
    });
    it("does not expose protected flags or the edit version without giving access", async () => {
        const { owner, ids, t, service } = await fixture();
        const id = (await service({ total_attendance: 1, guests_count: 1, tithers_count: 1,
            attendanceData: [{ ...checkin(ids.person), gave_tithe: true }] }))!._id;
        await t.run(async ctx => {
            const account = await ctx.db.query("crm_users").unique();
            await ctx.db.patch(account!._id, { can_view_giving: false });
        });
        await expect(owner.query(api.services.getForEdit, { id })).rejects.toThrow(/FORBIDDEN/);
        expect(JSON.stringify(await owner.query(api.services.getById, { id }))).not.toMatch(/gave_tithe|tithers_count|version/);
    });
    it("keeps unnamed headcounts and expected plans separate, reconciles date corrections/removals", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        await t.run(ctx => ctx.db.patch(ids.person, { member_status: "member" }));
        const c = await commitment();
        const p = await owner.mutation(api.crm.setAttendancePlan, { personId: ids.person, leaderId: ids.leader, serviceDate: "2026-08-02", status: "confirmed" });
        expect(await t.run(ctx => ctx.db.query("attendance").collect())).toHaveLength(0);
        const s = await service({ total_attendance: 5 });
        await owner.mutation(api.crm.setAttendancePlan, { personId: ids.person, leaderId: ids.leader, serviceDate: "2026-08-02", status: "attended" });
        expect(await t.run(ctx => ctx.db.get(s!._id))).toMatchObject({ total_attendance: 6, unnamed_attendance_count: 5 });
        await owner.mutation(api.services.update, { id: s!._id, service_date: "2026-07-26" });
        expect(await t.run(ctx => ctx.db.get(p!._id))).toMatchObject({ service_date: "2026-07-26", status: "attended" });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ gathering_date: "2026-07-26", resolution: "attended" });
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({ first_visit_date: "2026-07-26" });
        const row = (await t.run(ctx => ctx.db.query("attendance").collect()))[0];
        await owner.mutation(api.attendance.remove, { id: row._id });
        expect(await t.run(ctx => ctx.db.get(p!._id))).toMatchObject({ status: "confirmed" });
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "pending" });
        expect(await t.run(ctx => ctx.db.get(s!._id))).toMatchObject({ total_attendance: 5 });
        expect((await t.run(ctx => ctx.db.get(ids.person)))?.first_visit_date).toBeUndefined();
    });
    it("corrects a legacy Monday record into the existing Sunday intention without losing it", async () => {
        for (const path of ["record", "update"] as const) {
            const { t, owner, ids, service } = await fixture();
            await t.run(ctx => ctx.db.patch(ids.person, { member_status: "member" }));
            const plan = await owner.mutation(api.crm.setAttendancePlan, { personId: ids.person, leaderId: ids.leader, serviceDate: "2026-10-11", status: "confirmed", notes: "Keep this Sunday intention" });
            // Reproduce a weekday record written by the old form/backend.
            const saved = await service({ service_date: "2026-10-04", total_attendance: 5, attendanceData: [{ ...checkin(ids.person), first_timer: false }] });
            await t.run(async ctx => {
                await ctx.db.patch(saved!._id, { service_date: "2026-10-12" });
                const derived = (await ctx.db.query("attendance_plans").collect()).find(p => p.generated_from_attendance);
                await ctx.db.patch(derived!._id, { service_date: "2026-10-12" });
            });
            if (path === "record") await service({ id: saved!._id, service_date: "2026-10-11", total_attendance: 5, attendanceData: [{ ...checkin(ids.person), first_timer: false }] });
            else await owner.mutation(api.services.update, { id: saved!._id, service_date: "2026-10-11" });
            expect(await t.run(ctx => ctx.db.get(plan!._id))).toMatchObject({ service_date: "2026-10-11", service_id: saved!._id, status: "attended", attendance_previous_status: "confirmed", notes: "Keep this Sunday intention", leader_id: ids.leader });
            expect(await t.run(ctx => ctx.db.query("attendance_plans").collect())).toHaveLength(1);
            expect(await t.run(ctx => ctx.db.get(saved!._id))).toMatchObject({ service_date: "2026-10-11", total_attendance: 5, unnamed_attendance_count: 4 });
            const row = (await t.run(ctx => ctx.db.query("attendance").collect()))[0];
            await owner.mutation(api.attendance.remove, { id: row._id });
            expect(await t.run(ctx => ctx.db.get(plan!._id))).toMatchObject({ status: "confirmed", notes: "Keep this Sunday intention" });
        }
    });
    it("preserves both independently entered plans when a correction genuinely conflicts", async () => {
        const { t, owner, ids, service } = await fixture();
        await t.run(ctx => ctx.db.patch(ids.person, { member_status: "member" }));
        const original = await t.run(ctx => ctx.db.insert("attendance_plans", { person_id: ids.person, leader_id: ids.leader, service_date: "2026-10-04", status: "confirmed", notes: "Original intention", created_at: stamp, updated_at: stamp }));
        const saved = await service({ service_date: "2026-10-04", total_attendance: 1, attendanceData: [{ ...checkin(ids.person), first_timer: false }] });
        const destination = await t.run(ctx => ctx.db.insert("attendance_plans", { person_id: ids.person, leader_id: ids.leader, service_date: "2026-10-11", status: "confirmed", notes: "Separate intention", created_at: stamp, updated_at: stamp }));
        await expect(owner.mutation(api.services.update, { id: saved!._id, service_date: "2026-10-11" })).rejects.toThrow(/Review their plans/);
        expect(await t.run(ctx => ctx.db.get(original))).toMatchObject({ service_date: "2026-10-04", status: "attended", notes: "Original intention" });
        expect(await t.run(ctx => ctx.db.get(destination))).toMatchObject({ service_date: "2026-10-11", status: "confirmed", notes: "Separate intention" });
        expect(await t.run(ctx => ctx.db.get(saved!._id))).toMatchObject({ service_date: "2026-10-04" });
    });
    it("rejects new weekday Sunday records and service type changes atomically", async () => {
        const { t, owner, service } = await fixture();
        await expect(service({ service_date: "2026-10-12" })).rejects.toThrow(/Choose a Sunday/);
        const midweek = await service({ service_date: "2026-10-12", service_type: "midweek_service" });
        await expect(owner.mutation(api.services.update, { id: midweek!._id, service_type: "sunday_service" })).rejects.toThrow(/Choose a Sunday/);
        expect(await t.run(ctx => ctx.db.get(midweek!._id))).toMatchObject({ service_date: "2026-10-12", service_type: "midweek_service" });
    });
    it("requires an existing, explicitly selected gathering on ambiguous dates", async () => {
        const { t, owner, service, commitment } = await fixture();
        const c = await commitment();
        await expect(owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended" })).rejects.toThrow(/No gathering/);
        expect(await t.run(ctx => ctx.db.query("services").collect())).toHaveLength(0);
        const s = await service(); await service({ service_time: "18:00" });
        await expect(owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, resolution: "attended" })).rejects.toThrow(/Several gatherings/);
        await owner.mutation(api.crm.resolveCommitment, { commitmentId: c!._id, serviceId: s!._id, resolution: "attended" });
        expect((await t.run(ctx => ctx.db.query("attendance").collect()))[0].service_id).toBe(s!._id);
    });
    it("rolls back invalid totals and missing people, and deduplicates request retries", async () => {
        const { t, owner, ids, service } = await fixture();
        for (const n of [-1, 0.5]) await expect(service({ total_attendance: n })).rejects.toThrow(/whole number/);
        await expect(service({ total_attendance: 0, attendanceData: [checkin(ids.person)] })).rejects.toThrow(/lower than named/);
        expect(await t.run(ctx => ctx.db.query("services").collect())).toHaveLength(0);
        const a = await service({ request_id: "retry" }); const b = await service({ request_id: "retry" });
        expect(a!._id).toBe(b!._id);
        await owner.mutation(api.attendance.bulkCreate, { records: [{ service_id: a!._id, person_id: ids.person }, { service_id: a!._id, person_id: ids.person }] });
        expect(await t.run(ctx => ctx.db.query("attendance").collect())).toHaveLength(1);
    });
    it("backdated meetings and absent rows respect first visits and atomic counts", async () => {
        const { t, owner, ids, commitment } = await fixture();
        const c = await commitment({ gatheringType: "bacenta" });
        const m = await owner.mutation(api.meetings.record, { request_id: "meeting-retry", meeting_date: "2026-08-02", meeting_type: "bacenta", unnamed_guests_count: 3, markComplete: true, attendanceData: [checkin(ids.person)] .map(({person_id,first_timer}) => ({ person_id, first_timer })) });
        expect(m.total_attendance).toBe(4);
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "attended", meeting_id: m._id });
        await owner.mutation(api.meetings.update, { id: m._id, meeting_date: "2026-07-20" });
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({ first_visit_date: "2026-07-20" });
        const edit = await owner.query(api.meetings.getForEdit, { id: m._id });
        await owner.mutation(api.meetings.syncAttendance, { meetingId: m._id, expectedRegisterVersion: edit.version, attendanceData: [{person_id: ids.person, first_timer: true, status: "absent"}], unnamedGuestsCount: 3, markComplete: true });
        expect((await t.run(ctx => ctx.db.get(ids.person)))?.first_visit_date).toBeUndefined();
        expect((await t.run(ctx => ctx.db.get(m._id)))?.attendance_count).toBe(3);
        await expect(owner.mutation(api.meetings.record, { meeting_date: "2026-08-03", meeting_type: "bacenta", unnamed_guests_count: -1, markComplete: true, attendanceData: [] })).rejects.toThrow();
        expect(await t.run(ctx => ctx.db.query("meetings").collect())).toHaveLength(1);
    });
    it("archives deleted gatherings and removes their check-ins and derived commitments", async () => {
        const { t, owner, ids, service, commitment } = await fixture();
        const c = await commitment(); const s = await service({total_attendance: 1, guests_count: 1, attendanceData: [checkin(ids.person)]});
        await owner.mutation(api.services.remove, { id: s!._id });
        expect(await t.run(ctx => ctx.db.query("attendance").collect())).toHaveLength(0);
        expect(await t.run(ctx => ctx.db.get(c!._id))).toMatchObject({ resolution: "cancelled" });
        expect(await t.run(ctx => ctx.db.query("record_recovery").collect())).toHaveLength(1);
        expect((await t.run(ctx => ctx.db.get(ids.person)))?.promises_kept).toBe(0);
    });
});

describe("care history and contact policies", () => {
    it("reconciles edited notes after a late create without duplicating care, history or tasks", async () => {
        const { t, owner, ids, care } = await fixture();
        const source = await owner.mutation(api.crm.createTask, { personId: ids.person, assignedLeaderId: ids.leader, dueDate: "2026-08-02", taskType: "member_care" });
        const initial = { request_id: "late", source_task_id: source!._id, notes: "Original" };
        const visit = await care(initial);
        const retry = { ...initial, retry: { notes: initial.notes }, notes: "Edited" };
        expect(await care(retry)).toMatchObject({ _id: visit!._id, notes: "Edited" });
        expect(await care(retry)).toMatchObject({ _id: visit!._id, notes: "Edited" });
        expect(await care(initial)).toMatchObject({ _id: visit!._id, notes: "Edited" });
        expect(await t.run(ctx => ctx.db.query("visitations").collect())).toHaveLength(1);
        expect(await t.run(ctx => ctx.db.query("follow_ups").collect())).toMatchObject([{ notes: "Edited" }]);
        expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(2);
        expect(await t.run(ctx => ctx.db.get(source!._id))).toMatchObject({ status: "completed", notes: "Edited" });
        await expect(care({ ...retry, request_id: "other" })).rejects.toThrow(/history/i);
    });
    it("keeps the new notes when a retry arrives before the first request and supports clearing notes", async () => {
        const { t, care } = await fixture();
        await care({ request_id: "first", notes: "New", retry: { notes: "Original" } });
        expect(await care({ request_id: "first", notes: "Original" })).toMatchObject({ notes: "New" });
        await care({ request_id: "clear", notes: "Old" });
        const cleared = await care({ request_id: "clear", retry: { notes: "Old" } });
        expect(cleared?.notes ?? "").toBe("");
        expect(await t.run(ctx => ctx.db.query("visitations").collect())).toHaveLength(2);
    });
    it("does not replace a subsequent correction or apply a retry to a different visit", async () => {
        const { t, owner, care } = await fixture();
        const visit = await care({ request_id: "conflict", notes: "Original" });
        const retry = { request_id: "conflict", retry: { notes: "Original" }, notes: "Draft" };
        await expect(care({ ...retry, visit_date: "2026-07-31" })).rejects.toThrow(/history/i);
        await owner.mutation(api.visitations.update, { id: visit!._id, notes: "Other correction" });
        await expect(care(retry)).rejects.toThrow(/history/i);
        expect((await t.run(ctx => ctx.db.get(visit!._id)))?.notes).toBe("Other correction");
    });
    it("keeps one corrected timeline, chronological caches and completed tasks after edits", async () => {
        const { t, owner, ids, care } = await fixture();
        const v = await care({ request_id: "care-retry", notes: "Original" });
        expect((await care({ request_id: "care-retry" }))!._id).toBe(v!._id);
        await owner.mutation(api.crm.completeTask, { taskId: v!.next_task_id!, outcome: "care_check_in", followUpDate: "2026-08-05", skipAutomaticNextTask: true });
        await owner.mutation(api.visitations.update, { id: v!._id, visit_date: "2026-08-01", notes: "Corrected" });
        const history = await t.run(ctx => ctx.db.query("follow_ups").collect());
        expect(history.filter(f => f.source_visitation_id === v!._id)).toHaveLength(1);
        expect(history.find(f => f.source_visitation_id === v!._id)).toMatchObject({ follow_up_date: "2026-08-01", notes: "Corrected" });
        expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(1);
        expect(await t.run(ctx => ctx.db.get(v!.next_task_id!))).toMatchObject({status: "completed"});
        expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject({total_follow_ups: 2, last_follow_up_date: "2026-08-05"});
        await owner.mutation(api.visitations.remove, { id: v!._id });
        expect(await t.run(ctx => ctx.db.query("follow_ups").collect())).toHaveLength(1);
        expect(await t.run(ctx => ctx.db.get(v!.next_task_id!))).toMatchObject({status: "completed"});
    });
    it("cancels generated open work on removal and never reopens it on a note correction", async () => {
        const { t, owner, care } = await fixture();
        const v = await care();
        await owner.mutation(api.visitations.update, { id: v!._id, follow_up_required: false });
        await owner.mutation(api.visitations.update, { id: v!._id, follow_up_required: true, follow_up_date: "2026-08-07", notes: "Corrected" });
        expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(1);
        expect(await t.run(ctx => ctx.db.get(v!.next_task_id!))).toMatchObject({status: "cancelled"});
        await owner.mutation(api.visitations.remove, {id: v!._id});
        expect(await t.run(ctx => ctx.db.query("follow_ups").collect())).toHaveLength(0);
        expect(await t.run(ctx => ctx.db.query("record_recovery").collect())).toHaveLength(1);
    });
    it("blocks paused/do-not-contact follow-up, but records attendance without scheduling contact", async () => {
        for (const policy of [{ is_paused: true }, { contact_category: "do_not_contact" }]) {
            const { t, owner, ids, service, commitment, care } = await fixture();
            const c = await commitment(); const s = await service();
            await t.run(ctx => ctx.db.patch(ids.person, policy));
            await expect(owner.mutation(api.crm.createTask, { personId: ids.person, assignedLeaderId: ids.leader, dueDate: "2026-08-05", taskType: "follow_up" })).rejects.toThrow();
            await expect(care()).rejects.toThrow();
            await expect(owner.mutation(api.follow_ups.create, {contact_id: ids.person, leader_id: ids.leader, follow_up_date: "2026-08-03", method: "call", outcome: "positive_conversation"})).rejects.toThrow();
            await owner.mutation(api.crm.resolveCommitment, {commitmentId: c!._id, serviceId: s!._id, resolution: "attended"});
            expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
            expect(await t.run(ctx => ctx.db.get(ids.person))).toMatchObject(policy);
        }
    });
});

describe("attendance and care correction edge cases", () => {
    it("moves first-timer markers to an earlier gathering and restores them after its removal", async () => {
        const { t, owner, ids, service } = await fixture();
        await service({total_attendance:1, guests_count:1, attendanceData:[checkin(ids.person)]});
        const m = await owner.mutation(api.meetings.record, {request_id:'earlier', meeting_date:'2026-07-20', meeting_type:'bacenta', unnamed_guests_count:0, markComplete:true, attendanceData:[{person_id:ids.person}]});
        expect((await t.run(ctx=>ctx.db.query('attendance').collect()))[0].first_timer).toBe(false);
        expect((await t.run(ctx=>ctx.db.query('meeting_attendance').collect()))[0].first_timer).toBe(true);
        await owner.mutation(api.meetings.remove,{id:m._id});
        expect((await t.run(ctx=>ctx.db.query('attendance').collect()))[0].first_timer).toBe(true);
        expect((await t.run(ctx=>ctx.db.get(ids.person)))?.first_visit_date).toBe('2026-08-02');
    });
    it("corrects attended to no-show and back without double-counting", async () => {
        const {t,owner,ids,service,commitment}=await fixture();
        const c=await commitment(); await service();
        for(const resolution of ['attended','no_show','attended','attended'] as const) {
            await owner.mutation(api.crm.resolveCommitment,{commitmentId:c!._id,resolution});
            expect((await t.run(ctx=>ctx.db.get(ids.person)))?.promises_kept).toBe(resolution==='attended'?1:0);
            expect((await t.run(ctx=>ctx.db.get(ids.person)))?.pipeline_stage).toBe(resolution==='attended'?'showed_up':'no_show');
        }
        expect(await t.run(ctx=>ctx.db.query('attendance').collect())).toHaveLength(1);
    });
    it("refuses future actual attendance and conflicting date corrections atomically", async()=>{
        const {t,owner,ids,service,commitment}=await fixture();
        const c=await commitment(); const s=await service({total_attendance:1,guests_count:1,attendanceData:[checkin(ids.person)]});
        await commitment({gatheringDate:'2026-07-26'});
        await expect(owner.mutation(api.services.update,{id:s!._id,service_date:'2026-07-26'})).rejects.toThrow(/conflicts/);
        await expect(owner.mutation(api.services.update,{id:s!._id,service_date:'2099-01-04'})).rejects.toThrow(/future/);
        expect((await t.run(ctx=>ctx.db.get(c!._id)))?.gathering_date).toBe('2026-08-02');
        expect((await t.run(ctx=>ctx.db.get(s!._id)))?.service_date).toBe('2026-08-02');
    });
    it("preserves manual milestones when attendance is removed",async()=>{
        const {t,owner,ids,service}=await fixture();
        await t.run(ctx=>ctx.db.patch(ids.person,{first_visit_date:'2025-01-01',salvation_decision:true,entry_point:'referral'}));
        const s=await service({total_attendance:1,guests_count:1,attendanceData:[checkin(ids.person)]});
        await owner.mutation(api.services.remove,{id:s!._id});
        expect(await t.run(ctx=>ctx.db.get(ids.person))).toMatchObject({first_visit_date:'2025-01-01',salvation_decision:true,entry_point:'referral'});
    });
    it("adopts an unlinked legacy care history even when old notes/dates have drifted",async()=>{
        const {t,owner,ids,care}=await fixture();
        const v=await care();
        await t.run(async ctx=>{
            const f=(await ctx.db.query('follow_ups').collect())[0];
            await ctx.db.patch(f._id,{source_visitation_id:undefined,follow_up_date:'2026-07-31',notes:'Old notes'});
        });
        await owner.mutation(api.visitations.update,{id:v!._id,notes:'Aligned notes'});
        const history=await t.run(ctx=>ctx.db.query('follow_ups').collect());
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({source_visitation_id:v!._id,follow_up_date:'2026-08-02',notes:'Aligned notes'});
        await expect(owner.mutation(api.visitations.update,{id:v!._id,follow_up_date:'2026-07-01'})).rejects.toThrow(/on or after/);
        expect((await t.run(ctx=>ctx.db.get(v!.next_task_id!)))?.due_date).toBe('2026-08-05');
        expect((await t.run(ctx=>ctx.db.get(ids.person)))?.total_follow_ups).toBe(1);
    });
    it("retains completion after correcting a source-task care interaction and removing it",async()=>{
        const {t,owner,ids,care}=await fixture();
        const source=await owner.mutation(api.crm.createTask,{personId:ids.person,assignedLeaderId:ids.leader,dueDate:'2026-08-02',taskType:'member_care'});
        const v=await care({source_task_id:source!._id,follow_up_required:false,follow_up_date:undefined});
        expect((await care({source_task_id:source!._id,follow_up_required:false,follow_up_date:undefined}))!._id).toBe(v!._id);
        await owner.mutation(api.visitations.update,{id:v!._id,notes:'Corrected source notes'});
        expect(await t.run(ctx=>ctx.db.get(source!._id))).toMatchObject({status:'completed',notes:'Corrected source notes'});
        await owner.mutation(api.visitations.remove,{id:v!._id});
        expect((await t.run(ctx=>ctx.db.get(source!._id)))?.status).toBe('completed');
        expect(await t.run(ctx=>ctx.db.query('follow_ups').collect())).toHaveLength(0);
    });
    it("deletes unambiguous pending gathering expectations and cancels dated open work",async()=>{
        const {t,owner,ids,service,commitment}=await fixture();
        const s=await service(); const c=await commitment();
        const task=await owner.mutation(api.crm.createTask,{personId:ids.person,assignedLeaderId:ids.leader,dueDate:'2026-08-02',taskType:'sunday_confirmation',gatheringType:'sunday_service',gatheringDate:'2026-08-02'});
        await owner.mutation(api.services.remove,{id:s!._id});
        expect((await t.run(ctx=>ctx.db.get(c!._id)))?.resolution).toBe('cancelled');
        expect((await t.run(ctx=>ctx.db.get(task!._id)))?.status).toBe('cancelled');
    });
    it("retains the administrator attendance boundary and hides linked care without a grant",async()=>{
        const {t,owner,ids,service,commitment,care}=await fixture();
        const c=await commitment(); const s=await service(); await care();
        await t.run(async ctx=>{
            await ctx.db.insert('crm_users',{external_auth_id:'https://fixture.example|leader',person_id:ids.leader,role:'leader',status:'active',created_at:stamp,updated_at:stamp});
            await ctx.db.insert('follow_up_assignments',{person_id:ids.person,assigned_leader_id:ids.leader,status:'active',assigned_at:stamp,created_at:stamp,updated_at:stamp});
        });
        const leader=t.withIdentity({tokenIdentifier:'https://fixture.example|leader',issuer:'https://fixture.example',subject:'leader'});
        await expect(leader.mutation(api.crm.resolveCommitment,{commitmentId:c!._id,serviceId:s!._id,resolution:'attended'})).rejects.toThrow(/FORBIDDEN/);
        expect(await t.run(ctx=>ctx.db.query('attendance').collect())).toHaveLength(0);
        expect(await leader.query(api.follow_ups.getByContact,{contactId:ids.person})).toEqual([]);
        expect(await owner.query(api.follow_ups.getByContact,{contactId:ids.person})).toHaveLength(1);
    });
});

describe('plans and promise timeline reconciliation',()=>{
    it('creates a member actual-attendance plan even without a prior expectation, and never duplicates it',async()=>{
        const {t,owner,ids,service}=await fixture();
        await t.run(ctx=>ctx.db.patch(ids.person,{member_status:'member'}));
        const s=await service({total_attendance:1,guests_count:0,attendanceData:[{...checkin(ids.person),first_timer:false}]});
        let plans=await t.run(ctx=>ctx.db.query('attendance_plans').collect());
        expect(plans).toHaveLength(1); expect(plans[0].status).toBe('attended');
        await owner.mutation(api.crm.setAttendancePlan,{personId:ids.person,leaderId:ids.leader,serviceDate:'2026-08-02',status:'attended'});
        expect(await t.run(ctx=>ctx.db.query('attendance_plans').collect())).toHaveLength(1);
        await owner.mutation(api.services.remove,{id:s!._id});
        expect(await t.run(ctx=>ctx.db.query('attendance_plans').collect())).toHaveLength(0);
    });
    it('tracks member Sunday confirmations and later missed reasons in the shared commitment history',async()=>{
        const {t,owner,ids}=await fixture();
        await t.run(ctx=>ctx.db.patch(ids.person,{member_status:'member'}));
        await owner.mutation(api.crm.setAttendancePlan,{personId:ids.person,leaderId:ids.leader,serviceDate:'2026-08-02',status:'confirmed',notes:'Confirmed by phone; plans to come with a friend'});
        let commitments=await t.run(ctx=>ctx.db.query('gathering_commitments').collect());
        expect(commitments).toHaveLength(1);
        expect(commitments[0]).toMatchObject({response:'yes',resolution:'pending',confirmation_note:'Confirmed by phone; plans to come with a friend'});
        expect(commitments[0].history?.at(-1)).toMatchObject({action:'confirmed',note:'Confirmed by phone; plans to come with a friend'});
        await owner.mutation(api.crm.setAttendancePlan,{personId:ids.person,leaderId:ids.leader,serviceDate:'2026-08-02',status:'absent',notes:'Called after church; transport fell through'});
        commitments=await t.run(ctx=>ctx.db.query('gathering_commitments').collect());
        expect(commitments[0]).toMatchObject({response:'yes',resolution:'no_show',resolution_note:'Called after church; transport fell through'});
        expect(commitments[0].history?.map(change=>change.action)).toEqual(['confirmed','no_show']);
    });

    it('automatically resolves a recorded Sunday yes as a no-show when the person is absent',async()=>{
        const {t,service,commitment}=await fixture();
        const expected=await commitment();
        await service({total_attendance:3,guests_count:0,attendanceData:[]});
        expect(await t.run(ctx=>ctx.db.get(expected!._id))).toMatchObject({response:'yes',resolution:'no_show'});
    });

    it('automatically marks an absent confirmed member while keeping attendees fulfilled',async()=>{
        const {t,owner,ids,service}=await fixture();
        await t.run(ctx=>ctx.db.patch(ids.person,{member_status:'member'}));
        const plan=await owner.mutation(api.crm.setAttendancePlan,{personId:ids.person,leaderId:ids.leader,serviceDate:'2026-08-02',status:'confirmed'});
        const s=await service({total_attendance:2,guests_count:0,attendanceData:[]});
        expect(await t.run(ctx=>ctx.db.get(plan!._id))).toMatchObject({status:'absent'});
        expect((await t.run(ctx=>ctx.db.query('gathering_commitments').collect()))[0]).toMatchObject({resolution:'no_show'});

        await service({id:s!._id,total_attendance:1,guests_count:0,attendanceData:[{...checkin(ids.person),first_timer:false}]});
        expect(await t.run(ctx=>ctx.db.get(plan!._id))).toMatchObject({status:'attended'});
        expect((await t.run(ctx=>ctx.db.query('gathering_commitments').collect()))[0]).toMatchObject({resolution:'attended'});
    });
    it('builds Sunday missed history from explicit yeses, distinct Sundays, reasons and open tasks', async()=>{
        const {t,owner,ids,service,commitment}=await fixture();
        const missedOne=await commitment({gatheringDate:'2026-08-02'});
        const attended=await commitment({gatheringDate:'2026-08-09'});
        const missedTwo=await commitment({gatheringDate:'2026-08-16'});
        const cancelled=await commitment({gatheringDate:'2026-08-23'});
        const pending=await commitment({gatheringDate:'2026-08-30'});
        await owner.mutation(api.crm.resolveCommitment,{commitmentId:missedOne!._id,resolution:'no_show',note:'Transport fell through'});
        const gathering=await service({service_date:'2026-08-09'});
        await owner.mutation(api.crm.resolveCommitment,{commitmentId:attended!._id,serviceId:gathering!._id,resolution:'attended'});
        await owner.mutation(api.crm.resolveCommitment,{commitmentId:missedTwo!._id,resolution:'no_show'});
        await owner.mutation(api.crm.resolveCommitment,{commitmentId:cancelled!._id,resolution:'cancelled'});
        const dashboard=await owner.query(api.crm.getDashboard,{serviceDate:'2026-09-27'});
        const row=dashboard.sunday_missed_history.find((item:any)=>item.person_id===ids.person);
        expect(row).toMatchObject({missed_count:2,decided_count:3,next_task:{status:'open',person_id:ids.person}});
        expect(row.missed_sundays.map((item:any)=>item.gathering_date)).toEqual(['2026-08-16','2026-08-02']);
        expect(row.missed_sundays.find((item:any)=>item._id===missedOne!._id)?.resolution_note).toBe('Transport fell through');
        expect(row.missed_sundays.some((item:any)=>item._id===cancelled!._id||item._id===pending!._id)).toBe(false);
    });
    it('lets an assigned care-enabled leader add a reason to a missed Sunday and retains note history',async()=>{
        const {t,owner,ids,commitment}=await fixture();
        const c=await commitment({gatheringDate:'2026-08-02'});
        await owner.mutation(api.crm.resolveCommitment,{commitmentId:c!._id,resolution:'no_show'});
        await t.run(async ctx=>{
            await ctx.db.insert('crm_users',{external_auth_id:'https://fixture.example|leader',person_id:ids.leader,role:'leader',can_view_confidential:true,status:'active',created_at:stamp,updated_at:stamp});
        });
        const leader=t.withIdentity({tokenIdentifier:'https://fixture.example|leader',issuer:'https://fixture.example',subject:'leader'});
        await expect(leader.mutation(api.crm.updateMissedSundayReason,{commitmentId:c!._id,note:'Should not be allowed yet'})).rejects.toThrow();
        expect(await t.run(ctx=>ctx.db.get(c!._id))).not.toHaveProperty('resolution_note');
        await t.run(ctx=>ctx.db.insert('follow_up_assignments',{person_id:ids.person,assigned_leader_id:ids.leader,status:'active',assigned_at:stamp,created_at:stamp,updated_at:stamp}));
        await leader.mutation(api.crm.updateMissedSundayReason,{commitmentId:c!._id,note:'Transport fell through'});
        const updated=await t.run(ctx=>ctx.db.get(c!._id));
        expect(updated).toMatchObject({resolution:'no_show',resolution_note:'Transport fell through'});
        expect(updated?.history?.map(change=>change.action)).toEqual(['confirmed','no_show','reason_added']);
        await expect(leader.mutation(api.crm.updateMissedSundayReason,{commitmentId:c!._id,note:'x'.repeat(501)})).rejects.toThrow(/500 characters/);
    });

    it('creates exactly one plan through CRM when the member had no plan',async()=>{
        const {t,owner,ids,service}=await fixture();
        await t.run(ctx=>ctx.db.patch(ids.person,{member_status:'member'})); await service();
        await owner.mutation(api.crm.setAttendancePlan,{personId:ids.person,leaderId:ids.leader,serviceDate:'2026-08-02',status:'attended'});
        expect(await t.run(ctx=>ctx.db.query('attendance_plans').collect())).toHaveLength(1);
        expect(await t.run(ctx=>ctx.db.query('attendance').collect())).toHaveLength(1);
    });
    it('corrects the promise history date alongside its commitment without counting it twice',async()=>{
        const {t,owner,ids,service}=await fixture();
        const task=await owner.mutation(api.crm.createTask,{personId:ids.person,assignedLeaderId:ids.leader,dueDate:'2026-08-01',taskType:'follow_up'});
        await owner.mutation(api.crm.completeTask,{taskId:task!._id,outcome:'promised_to_come',followUpDate:'2026-08-01',skipAutomaticNextTask:true,commitment:{gatheringType:'sunday_service',gatheringDate:'2026-08-02',response:'yes'}});
        const s=await service({total_attendance:1,guests_count:1,attendanceData:[checkin(ids.person)]});
        await owner.mutation(api.services.update,{id:s!._id,service_date:'2026-07-26'});
        const history=await t.run(ctx=>ctx.db.query('follow_ups').collect());
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({promised_date:'2026-07-26',gathering_date:'2026-07-26',promise_fulfilled:true});
        expect((await t.run(ctx=>ctx.db.get(ids.person)))?.promises_kept).toBe(1);
        await expect(owner.mutation(api.follow_ups.resolvePromise,{follow_up_id:history[0]._id,fulfilled:true})).rejects.toThrow(/retired/);
    });
});
