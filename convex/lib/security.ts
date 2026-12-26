import { ConvexError } from "convex/values";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { mutation as rawMutation, query as rawQuery, type QueryCtx, type MutationCtx } from "../_generated/server";
import type { QueryBuilder, MutationBuilder } from "convex/server";
import { wrapDatabaseReader, wrapDatabaseWriter, type Rules } from "convex-helpers/server/rowLevelSecurity";
import { matchesGatheringType } from "./attendanceWorkflow";

export const isAdmin = (user: Doc<"crm_users">) => user.role === "owner" || user.role === "admin";
export const canViewGiving = (user: Doc<"crm_users">) => isAdmin(user) && (user.can_view_giving ?? user.can_view_confidential) === true;
const attendanceContexts = new WeakSet<object>();
const developmentSummaryContexts = new WeakSet<object>();
const authenticatedUsers = new WeakMap<object, Doc<"crm_users">>();
export function authenticatedUser(ctx: object) {
  const user = authenticatedUsers.get(ctx);
  if (!user) throw new ConvexError("UNAUTHENTICATED");
  return user;
}
export const managesAttendance = (ctx: object) => attendanceContexts.has(ctx);
export function forbidden(): never { throw new ConvexError("FORBIDDEN"); }

// Password identities must verify their mailbox before requesting or using access.
// Existing provider identities retain their exact issuer/subject binding.
export function requireVerifiedPasswordEmail(identity: { subject: string; emailVerified?: boolean }) {
  if (identity.subject.startsWith("auth0|") && identity.emailVerified !== true) {
    throw new ConvexError("EMAIL_VERIFICATION_REQUIRED");
  }
}

export async function requireUser(ctx: QueryCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new ConvexError("UNAUTHENTICATED");
  requireVerifiedPasswordEmail(identity);
  // The verified issuer + subject is the key. Email and church leadership fields
  // are neither login credentials nor authority to grant access.
  const user = await ctx.db.query("crm_users")
    .withIndex("by_external_auth_id", q => q.eq("external_auth_id", identity.tokenIdentifier)).unique();
  if (!user || user.status !== "active") throw new ConvexError("ACCOUNT_NOT_APPROVED");
  return user;
}

const givingKeys = new Set([
  "is_tither", "gave_tithe", "tithers_count", "unnamed_tithers_count", "tithing",
]);
const careKeys = new Set([
  "note", "commitmentNote", "confirmation_note", "resolution_note", "response_note", "response_note_at",
  "change_reason", "absence_reason", "absenceReason", "source_visitation_id",
  "discipleship_reviews", "notes", "reason", "pause_reason", "description", "nextReason", "closeReason",
]);
function hasRestrictedInput(value: unknown, keys: Set<string>): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    (keys.has(key) && child !== undefined)
    || (key === "clear_fields" && Array.isArray(child) && child.some(field => keys.has(field)))
    || hasRestrictedInput(child, keys));
}

type TaskResult = Pick<Doc<"follow_up_tasks">, "_id" | "person_id" | "outcome">;

export function redactRestricted(value: any, keys: Set<string>, tasks?: TaskResult[]): any {
  if (Array.isArray(value)) return value.map(item => redactRestricted(item, keys, tasks));
  if (!value || typeof value !== "object") return value;
  const copy = Object.fromEntries(Object.entries(value)
    .filter(([key]) => !keys.has(key))
    .map(([key, child]) => [key, redactRestricted(child, keys, tasks)]));
  if (keys.has("source_visitation_id")) {
    // A scheduled care task's priority is derived directly from the visit outcome.
    if (value.source_visitation_id) delete copy.priority;
    if (value.task_type && value.outcome !== undefined) {
      if (tasks && value._id && value.person_id) tasks.push(copy as TaskResult);
      else delete copy.outcome;
    }
  }
  return copy;
}

// A visit can close an ordinary task without marking the task as care. Repeat
// only an outcome independently visible for the same person and source task.
// Reuse the profile's scoped history. Elsewhere look up only returned task IDs.
async function projectTaskOutcomes(ctx: QueryCtx, tasks: TaskResult[], history?: Doc<"follow_ups">[]) {
  const visible = new Map<Id<"follow_up_tasks">, Doc<"follow_ups">>();
  if (history) {
    for (const row of history) {
      if (row.source_task_id && !row.entered_in_error) visible.set(row.source_task_id, row);
    }
  } else {
    await Promise.all([...new Set(tasks.map(task => task._id))].map(async id => {
      const row = await ctx.db.query("follow_ups").withIndex("by_source_task", q => q.eq("source_task_id", id))
        .filter(q => q.neq(q.field("entered_in_error"), true)).order("desc").first();
      if (row) visible.set(id, row);
    }));
  }
  for (const task of tasks) {
    const row = visible.get(task._id);
    if (!row || row.contact_id !== task.person_id || row.outcome !== task.outcome) delete task.outcome;
  }
}

export const redactConfidential = (value: any) => redactRestricted(value, new Set([...givingKeys, ...careKeys]));

// Unlisted mutations require an administrator. Leaders cannot assign their own
// scope, delete people, run global reconciliation, or change account permissions.
const leaderMutations = new Set([
  "people:addDiscipleshipReview", "people:update", "evangelism:create", "evangelism:update",
  "people:createGrowthAgreement", "people:reviewGrowthAgreement",
  "crm:createTask", "crm:completeTask", "crm:moveToLater", "crm:recordCommitment",
  "crm:resolveCommitment", "crm:setAttendancePlan", "crm:recordSundayResponse", "crm:updateMissedSundayReason",
  "corrections:correctFollowUp", "corrections:correctCommitment",
  "follow_ups:create", "follow_ups:resolvePromise", "follow_ups:bulkResolvePromises",
  "visitations:create", "visitations:update",
  "meetingPrograms:update", "meetingPrograms:syncPeople", "meetings:record", "meetings:syncAttendance",
  "meetingFollowUps:setAbsenceReason", "meetingFollowUps:createTask",
  "meetingPrograms:addGuest",
]);

type AccessScope = {
  write: boolean;
  developmentSummary: boolean;
  outreachCreate: boolean;
  meetingAttendanceWrite: boolean;
  journeyOverview: boolean;
  visitEvidenceRead: boolean;
  editMeetingId?: string;
};

async function securedContext(ctx: QueryCtx | MutationCtx, user: Doc<"crm_users">, scope: AccessScope) {
  const { write, developmentSummary, outreachCreate, meetingAttendanceWrite, journeyOverview, visitEvidenceRead, editMeetingId } = scope;
  const admin = isAdmin(user);
  const assignments = user.person_id && !admin ? await ctx.db.query("follow_up_assignments")
    .withIndex("by_leader_status", q => q.eq("assigned_leader_id", user.person_id!).eq("status", "active")).collect() : [];
  const assigned = new Set<string>(assignments.map(a => a.person_id));
  const leaderLinksRaw = user.person_id && !admin ? await ctx.db.query("meeting_program_leaders")
    .withIndex("by_person", q => q.eq("person_id", user.person_id!)).collect() : [];
  const leaderLinks = (await Promise.all(leaderLinksRaw.map(async link => {
    const program = await ctx.db.get(link.program_id);
    return program?.active && program.category === "bacenta" ? link : null;
  }))).filter((link): link is NonNullable<typeof link> => link !== null);
  const managedPrograms = new Set(leaderLinks.map(link => String(link.program_id)));
  const managedMeetings = new Set<string>();
  const createdMeetings = new Set<string>();
  const programmePeople = new Set<string>();
  for (const link of leaderLinks) {
    const [members, meetings] = await Promise.all([
      ctx.db.query("meeting_program_members").withIndex("by_program", q => q.eq("program_id", link.program_id)).collect(),
      ctx.db.query("meetings").withIndex("by_program", q => q.eq("program_id", link.program_id)).collect(),
    ]);
    members.filter(member => member.status === "active").forEach(member => programmePeople.add(String(member.person_id)));
    for (const meeting of meetings) {
      managedMeetings.add(String(meeting._id));
    }
  }
  const createdContacts = new Set<string>();
  const canPerson = (id: string) => admin || assigned.has(id) || programmePeople.has(id) || id === user.person_id;
  const canReadFollowUp = (row: Doc<"follow_ups">) => canPerson(row.contact_id)
    && (user.can_view_confidential === true || (row.source_visitation_id === undefined && row.care_status === undefined));
  const canMeeting = (id: string) => admin || managedMeetings.has(id) || createdMeetings.has(id);
  const canProgramme = (id: string) => admin || managedPrograms.has(id);
  const canRecord = (doc: any) => admin || Boolean(doc.person_id && canPerson(String(doc.person_id)));
  const ownAction = (doc: any) => admin || (!doc.assigned_leader_id || doc.assigned_leader_id === user.person_id);
  const linked = { read: async (_: unknown, doc: any) => canRecord(doc),
    modify: async (_: unknown, doc: any) => canRecord(doc) && ownAction(doc),
    insert: async (_: unknown, doc: any) => canRecord(doc) && ownAction(doc) };
  const adminOnly = { read: async () => admin, modify: async () => admin, insert: async () => admin };
  const deny = { read: async () => false, modify: async () => false, insert: async () => false };
  // A new table must explicitly choose a policy before the backend type-checks.
  const rules: Required<Rules<unknown, DataModel>> = {
    crm_users: deny, access_requests: deny, security_audit: deny,
    memory_albums: deny, memory_media: deny,
    people: {
      read: async (_, doc) => canPerson(doc._id),
      modify: async (_, doc) => admin || ((doc._id !== user.person_id || meetingAttendanceWrite) &&
        (assigned.has(doc._id) || programmePeople.has(String(doc._id)))),
      insert: async () => admin || outreachCreate,
    },
    follow_up_assignments: { ...adminOnly, read: linked.read,
      insert: async (_, doc) => admin || (outreachCreate && createdContacts.has(doc.person_id)
        && doc.assigned_leader_id === user.person_id && doc.status === "active"),
    },
    follow_up_tasks: {
      read: async (_, doc) => canRecord(doc),
      modify: async (_, doc) => canRecord(doc) && ownAction(doc),
      insert: async (_, doc) => canRecord(doc) && ownAction(doc),
    }, gathering_commitments: linked, attendance_plans: linked,
    guest_invitations: { ...adminOnly, read: async (_, doc) => admin || Boolean(user.person_id && doc.responsible_leader_id === user.person_id) },
    growth_agreements: { ...linked, read: async (_, doc) => Boolean(user.can_view_confidential) && canRecord(doc) },
    growth_agreement_reviews: { ...linked, read: async (_, doc) => Boolean(user.can_view_confidential) && canRecord(doc) },
    attendance: { ...linked, modify: adminOnly.modify, insert: adminOnly.insert },
    meeting_attendance: {
      read: async (_, doc) => {
        if (canPerson(String(doc.person_id))) return true;
        // A member may have left the leader's scope since this register was
        // completed. Never offer a filtered subset as a replacement register.
        if (editMeetingId === doc.meeting_id && canMeeting(editMeetingId)) {
          throw new ConvexError("Ask an administrator to edit this meeting. You no longer have access to the full register.");
        }
        return false;
      },
      modify: async (_, doc) => canMeeting(String(doc.meeting_id)) && canPerson(String(doc.person_id)),
      insert: async (_, doc) => canMeeting(String(doc.meeting_id)) && canPerson(String(doc.person_id)),
    },
    follow_ups: {
      read: async (_, doc) => canReadFollowUp(doc),
      modify: async (_, doc) => canReadFollowUp(doc) && (admin || doc.leader_id === user.person_id),
      insert: async (_, doc) => admin || (canPerson(String(doc.contact_id)) && doc.leader_id === user.person_id),
    },
    // Care purpose/outcome can itself reveal confidential pastoral information.
    visitations: {
      read: async (_, doc) => Boolean(user.can_view_confidential) && canRecord(doc),
      modify: async (_, doc) => Boolean(user.can_view_confidential) && canRecord(doc) && (admin || doc.visited_by_id === user.person_id),
      insert: async (_, doc) => Boolean(user.can_view_confidential) && canRecord(doc),
    },
    // Development's purpose-built summary query may read the minimum gathering
    // metadata needed to interpret already-scoped attendance. It returns no
    // rosters, financial amounts, or general gathering records.
    services: developmentSummary || journeyOverview ? { read: async () => true, modify: adminOnly.modify, insert: adminOnly.insert } : adminOnly,
    meetings: developmentSummary || journeyOverview ? { read: async () => true, modify: async (_, doc) => canMeeting(String(doc._id)), insert: async (_, doc) => canProgramme(String(doc.program_id)) } : {
      read: async (_, doc) => canMeeting(String(doc._id)), modify: async (_, doc) => canMeeting(String(doc._id)), insert: async (_, doc) => canProgramme(String(doc.program_id)),
    },
    meeting_programs: developmentSummary ? { read: async () => true, modify: async (_, doc) => canProgramme(String(doc._id)), insert: adminOnly.insert } : {
      read: async (_, doc) => canProgramme(String(doc._id)), modify: async (_, doc) => canProgramme(String(doc._id)), insert: adminOnly.insert,
    },
    meeting_program_leaders: { read: async (_, doc) => canProgramme(String(doc.program_id)), modify: adminOnly.modify, insert: adminOnly.insert },
    meeting_program_members: { read: async (_, doc) => canProgramme(String(doc.program_id)), modify: async (_, doc) => canProgramme(String(doc.program_id)), insert: async (_, doc) => canProgramme(String(doc.program_id)) },
    church_settings: { read: async () => true, modify: adminOnly.modify, insert: adminOnly.insert },
    contact_collectors: {
      read: async (_, doc) => canPerson(String(doc.person_id)),
      modify: async (_, doc) => admin || (canPerson(String(doc.person_id)) && doc.collector_id === user.person_id),
      insert: async (_, doc) => admin || (canPerson(String(doc.person_id)) && doc.collector_id === user.person_id),
    },
    service_register_entries: adminOnly,
    service_templates: adminOnly,
    attendance_visit_evidence: visitEvidenceRead
      ? { ...adminOnly, read: async (_, doc) => canPerson(String(doc.person_id)) }
      : adminOnly,
    church_import_batches: adminOnly,
    church_import_rows: adminOnly,
    historical_import_notes: adminOnly,
    activities: adminOnly, service_photos: adminOnly, record_recovery: adminOnly,
  };
  const config = { defaultPolicy: "deny" as const };
  if (!write) return { ...ctx, db: wrapDatabaseReader({}, ctx.db, rules, config) };
  const rawDb = (ctx as MutationCtx).db;
  const guarded = wrapDatabaseWriter({}, rawDb, rules, config);
  // RLS checks the old row on patch. Also check the resulting relationships,
  // otherwise a leader could move a permitted row to an unassigned person.
  const db = new Proxy(guarded, {
    get(target, prop) {
      if (!["insert", "patch", "replace", "delete"].includes(String(prop))) {
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: any[]) => {
        const operation = String(prop);
        const old: any = operation === "insert" ? null : await rawDb.get(args[0]);
        const payload = operation === "delete" ? undefined : { ...args[1] };
        if (payload) {
          // A status-only update from a redacted form must not clear a note
          // that the worker could not see. Resolution changes have their own history.
          if (!user.can_view_confidential && operation === "patch" && old) {
            if (payload.confirmation_note === undefined && old.confirmation_note !== undefined) delete payload.confirmation_note;
            if (payload.notes === undefined && old.notes !== undefined) delete payload.notes;
          }
          // Legacy person-based fields remain for compatibility; the audit user
          // below is the authoritative actor even if no person is linked.
          for (const key of ["created_by_id", "assigned_by_id", "completed_by_id"]) {
            if (key in payload) payload[key] = user.person_id;
          }
          if (!admin) {
            const next = { ...old, ...payload };
            if (next.person_id && !canPerson(String(next.person_id)) && !(args[0] === "meeting_attendance" && canMeeting(String(next.meeting_id))) && !(old?.meeting_id && canMeeting(String(old.meeting_id)) && String(next.person_id) === String(old.person_id))) forbidden();
            if (next.contact_id && !canPerson(String(next.contact_id))) forbidden();
            if (next.assigned_leader_id && next.assigned_leader_id !== user.person_id) forbidden();
            for (const key of ["leader_id", "visited_by_id"]) {
              if (key in payload && payload[key] !== user.person_id) forbidden();
            }
            if (old && rawDb.normalizeId("people", old._id)) {
              // Test the resulting values, including explicit clears and aliases
              // translated by Evangelism. A roster never grants self-edit rights.
              if (old._id === user.person_id) {
                // Completing a meeting also recomputes attendance for leaders
                // on its roster. Allow only that server-derived patch.
                const derivedFields = ["first_visit_date", "member_status", "pipeline_stage", "warmth_score",
                  "attendance_milestones", "promises_kept", "updated_at"];
                if (!meetingAttendanceWrite || operation !== "patch" ||
                  Object.keys(payload).some(key => !derivedFields.includes(key))) forbidden();
              }
              const person = operation === "replace" ? payload : next;
              for (const key of ["role", "church_role", "source_church_role", "leader_id", "invited_by_id",
                "collected_by_id", "membership_date", "is_baptised", "completed_schools", "merged_into_id"]) {
                if (JSON.stringify(person[key]) !== JSON.stringify(old[key])) forbidden();
              }
              if (old.contact_category === "do_not_contact" && person.contact_category !== old.contact_category) forbidden();
              // Only attendance reconciliation derives first visits and guest status.
              if (!meetingAttendanceWrite && person.first_visit_date !== old.first_visit_date) forbidden();
              if (person.member_status !== old.member_status &&
                !(meetingAttendanceWrite && old.member_status === "contact" && person.member_status === "guest")) forbidden();
            }
          }
          args[1] = payload;
        }
        const result = await (target as any)[operation](...args);
        if (operation === "insert" && args[0] === "meetings" && canProgramme(String(payload?.program_id))) createdMeetings.add(String(result));
        if (outreachCreate && operation === "insert" && args[0] === "people") {
          // Scope expands only to the new row created in this transaction.
          createdContacts.add(String(result));
          assigned.add(String(result));
        }
        await rawDb.insert("security_audit", {
          actor_user_id: user._id,
          operation,
          record_id: String(operation === "insert" ? result : args[0]),
          created_at: new Date().toISOString(),
        });
        return result;
      };
    },
  });
  return { ...ctx, db };
}

function authenticateBuilder(builder: any, name: string, write: boolean) {
  return (definition: any) => builder({ ...definition, handler: async (ctx: any, input: any) => {
    const user = await requireUser(ctx);
    if (user.role === "viewer") forbidden(); // Summary-only API is separate.
    if (write && !isAdmin(user) && !leaderMutations.has(name)) forbidden();
    if (!isAdmin(user) && name === "meetings:record" && (!input.program_id || input.title || input.id && (await ctx.db.get(input.id))?.program_id !== input.program_id)) forbidden();
    if (!isAdmin(user) && name === "crm:resolveCommitment") {
      const commitment = await ctx.db.get(input.commitmentId);
      if (input.resolution !== "cancelled" || commitment?.gathering_type !== "sunday_service" || commitment?.resolution !== "pending") forbidden();
    }
    if (!isAdmin(user) && name === "crm:setAttendancePlan" && ["attended", "absent"].includes(input.status)) forbidden();
    if (!isAdmin(user) && name === "corrections:correctCommitment") {
      const commitment = await ctx.db.get(input.commitmentId);
      if (commitment?.resolution === "attended") forbidden();
      if (commitment) {
        const serviceRows = await ctx.db.query("attendance").withIndex("by_person", (q: any) => q.eq("person_id", commitment.person_id)).collect();
        for (const row of serviceRows) { const service = await ctx.db.get(row.service_id); if (service?.service_date === commitment.gathering_date && matchesGatheringType(service, true, commitment.gathering_type)) forbidden(); }
        const meetingRows = await ctx.db.query("meeting_attendance").withIndex("by_person", (q: any) => q.eq("person_id", commitment.person_id)).collect();
        for (const row of meetingRows) { const meeting = await ctx.db.get(row.meeting_id); if ((row.status ? row.status === "present" : row.attended !== false) && meeting?.meeting_date === commitment.gathering_date && matchesGatheringType(meeting, false, commitment.gathering_type)) forbidden(); }
      }
    }
    const careInput = name === "meetingPrograms:update" ? { ...input, description: undefined }
      : name.startsWith("corrections:") ? { ...input, reason: undefined } : input;
    if (write && !user.can_view_confidential && hasRestrictedInput(careInput, careKeys)) forbidden();
    if (write && !canViewGiving(user) && hasRestrictedInput(input, givingKeys)) forbidden();
    if (name.startsWith("visitations:") && !user.can_view_confidential) forbidden();
    if (["people:getMergePreview", "people:mergeReviewed", "people:remove"].includes(name)) {
      if (!isAdmin(user) || !user.can_view_confidential) forbidden();
      for (const id of [input.id, input.sourceId, input.targetId].filter(Boolean)) {
        const accounts = await ctx.db.query("crm_users").withIndex("by_person", (q: any) => q.eq("person_id", id)).collect();
        if (accounts.length) throw new ConvexError("UNLINK_ACCOUNT_BEFORE_DELETION_OR_MERGE");
      }
    }
    const args = { ...input };
    if (write) {
      for (const key of ["assignedById", "createdById", "completedById", "reactivatedById"]) {
        if (key in definition.args) args[key] = user.person_id;
      }
      if (name === "crm:completeTask" || name === "follow_ups:create" || name === "visitations:create") {
        if (!user.person_id) throw new ConvexError("LINKED_PERSON_REQUIRED");
        if (name === "crm:completeTask") args.leaderId = user.person_id;
        if (name === "follow_ups:create") args.leader_id = user.person_id;
        if (name === "visitations:create") {
          args.visited_by_id = user.person_id;
          delete args.visited_by_name;
        }
      }
      if (!isAdmin(user) && ["crm:recordCommitment", "crm:resolveCommitment", "crm:setAttendancePlan", "crm:recordSundayResponse"].includes(name)) {
        if (!user.person_id) throw new ConvexError("LINKED_PERSON_REQUIRED");
        args.leaderId = user.person_id;
      }
    }
    const outreachCreate = ["evangelism:create", "meetingPrograms:addGuest"].includes(name) && !isAdmin(user);
    if (outreachCreate) {
      if (!user.person_id) throw new ConvexError("LINKED_PERSON_REQUIRED");
      if (name === "evangelism:create") {
        for (const field of ["assigned_leader_id", "collected_by_id", "invited_by_id"]) {
          if (args[field] && args[field] !== user.person_id) forbidden();
        }
        if (args.converted || args.conversion_date || args.attended_church || args.first_visit_date) forbidden();
        args.assigned_leader_id = user.person_id;
        args.collected_by_id = user.person_id;
      }
    }
    const developmentSummary = name === "people:getDevelopmentSummary";
    const journeyOverview = name === "crm:getJourneyOverview";
    const meetingAttendanceWrite = ["meetings:record", "meetings:syncAttendance"].includes(name);
    const visitEvidenceRead = journeyOverview || ["attendance:getByService", "attendance:getByPerson"].includes(name);
    const editMeetingId = name === "meetings:getForEdit" || name === "meetings:record" ? input.id
      : name === "meetings:syncAttendance" ? input.meetingId : undefined;
    const guardedContext = await securedContext(ctx, user, {
      write, developmentSummary, outreachCreate, meetingAttendanceWrite, journeyOverview, visitEvidenceRead, editMeetingId,
    });
    authenticatedUsers.set(guardedContext, user);
    if (isAdmin(user)) attendanceContexts.add(guardedContext);
    if (developmentSummary) developmentSummaryContexts.add(guardedContext);
    // A leader may record expectations, but cannot create a contradictory late
    // expectation after actual attendance. Check only an already scoped person.
    if (write && (name === "crm:recordSundayResponse" || (!isAdmin(user) && ["crm:recordCommitment", "crm:completeTask"].includes(name)))) {
      const task = name === "crm:completeTask" ? await guardedContext.db.get(args.taskId) : null;
      const personId = args.personId ?? (task as any)?.person_id;
      const day = args.commitment?.gatheringDate ?? args.gatheringDate ?? args.serviceDate;
      if (personId && day && await guardedContext.db.get(personId)) {
        const rows = await ctx.db.query("attendance").withIndex("by_person", (q: any) => q.eq("person_id", personId)).collect();
        const meetings = await ctx.db.query("meeting_attendance").withIndex("by_person", (q: any) => q.eq("person_id", personId)).collect();
        for (const row of rows) if ((await ctx.db.get(row.service_id))?.service_date === day) throw new ConvexError("Actual attendance already exists for this date. An administrator must reconcile this commitment.");
        for (const row of meetings) if ((row.status ? row.status === "present" : row.attended !== false) && (await ctx.db.get(row.meeting_id))?.meeting_date === day) throw new ConvexError("Actual attendance already exists for this date. An administrator must reconcile this commitment.");
      }
    }
    const result = await definition.handler(guardedContext, args);
    if (user.can_view_confidential && canViewGiving(user)) return result;
    const tasks: TaskResult[] = [];
    const restricted = new Set([...(user.can_view_confidential ? [] : careKeys), ...(canViewGiving(user) ? [] : givingKeys)]);
    const redacted = redactRestricted(result, restricted, user.can_view_confidential ? undefined : tasks);
    if (tasks.length) await projectTaskOutcomes(guardedContext, tasks, name === "crm:getContactProfile" ? result.follow_ups : undefined);
    if (["meetingPrograms:getAll", "meetingPrograms:update"].includes(name)) {
      const restore = (original: any, safe: any) => original && safe && typeof original === "object"
        ? { ...safe, description: original.description } : safe;
      return Array.isArray(result) ? result.map((item, index) => restore(item, redacted[index])) : restore(result, redacted);
    }
    if (name === "meetingPrograms:getLeaderWorkspace" && result?.programs && redacted?.programs) {
      return { ...redacted, programs: redacted.programs.map((program: any, index: number) => ({
        ...program, description: result.programs[index]?.description,
      })) };
    }
    return redacted;
  }});
}

// Preserve Convex's argument inference while routing every handler through the
// same authentication, row scope, confidentiality and audit boundary.
export const queryFor = (name: string): QueryBuilder<DataModel, "public"> => authenticateBuilder(rawQuery, name, false);
export const mutationFor = (name: string): MutationBuilder<DataModel, "public"> => authenticateBuilder(rawMutation, name, true);
export const isDevelopmentSummaryContext = (ctx: object) => developmentSummaryContexts.has(ctx);
