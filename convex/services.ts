import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { authenticatedUser, canViewGiving, forbidden, queryFor, mutationFor } from "./lib/security";
import { actualDate, confirmExplicitFirstVisit, date, deleteGathering, prepareServiceCounts, reconcileServiceCounts, serviceRows, syncServiceAttendance } from "./lib/attendanceWorkflow";

import { v, ConvexError } from "convex/values";

async function servicePhotoReferences(ctx: QueryCtx, serviceId: Id<"services">, requireAll = false) {
    const photos = await ctx.db.query("service_photos")
        .withIndex("by_service", q => q.eq("service_id", serviceId))
        .collect();
    const entries = await Promise.all(photos.map(async photo => ({
        id: photo._id,
        url: await ctx.storage.getUrl(photo.storage_id),
    })));
    const available = entries.filter(entry => entry.url);
    if (requireAll && available.length !== entries.length) throw new ConvexError("A saved service photo could not be loaded.");
    return { ids: available.map(entry => entry.id), urls: available.map(entry => entry.url) };
}

async function enrichService(ctx: any, service: any, attendance: any[], personCache?: Map<string, Promise<any>>) {
    const getPerson = (personId: any) => {
        if (!personCache) return ctx.db.get(personId);
        const key = String(personId);
        const existing = personCache.get(key);
        if (existing) return existing;
        const pending: Promise<any> = ctx.db.get(personId);
        personCache.set(key, pending);
        return pending;
    };
    const individuals = (await Promise.all(attendance.map((record: any) => getPerson(record.person_id))))
        .filter(Boolean);
    const photos = await servicePhotoReferences(ctx, service._id);
    return {
        ...service,
        // Legacy URL values remain readable; all newly recorded images are
        // resolved from storage IDs in service_photos.
        photos: [...(service.photos || []), ...photos.urls],
        photo_ids: photos.ids,
        individuals,
    };
}

function validateServiceDate(serviceDate: string, serviceType: string) {
    date(serviceDate);
    if (serviceType === "sunday_service" && new Date(`${serviceDate}T12:00:00Z`).getUTCDay() !== 0) {
        throw new ConvexError("Choose a Sunday for a Sunday service.");
    }
}

// Get all services sorted by date descending
export const getAll = queryFor("services:getAll")({
    args: {},
    handler: async (ctx) => {
        const services = await ctx.db.query("services").withIndex("by_service_date").order("desc").collect();
        const personCache = new Map<string, Promise<any>>();
        const enriched = await Promise.all(services.map(async (service) => {
            const attendance = await ctx.db
                .query("attendance")
                .withIndex("by_service", (q) => q.eq("service_id", service._id))
                .collect();
            return await enrichService(ctx, service, attendance, personCache);
        }));
        return enriched;
    },
});

// Get service by ID
export const getById = queryFor("services:getById")({
    args: { id: v.id("services") },
    handler: async (ctx, args) => {
        const service = await ctx.db.get(args.id);
        if (!service) return null;
        const attendance = await ctx.db
            .query("attendance")
            .withIndex("by_service", (q) => q.eq("service_id", args.id))
            .collect();
        return await enrichService(ctx, service, attendance);
    },
});

// Compare what an editor could overwrite, independent of row order, timestamps
// and temporary photo URLs. Explicit first visits live outside attendance rows.
async function editRegister(ctx: QueryCtx, service: Doc<"services">, photoIds: Id<"service_photos">[]) {
    const rows = await serviceRows(ctx, service._id);
    const attendanceData = await Promise.all(rows.map(async row => {
        const evidence = await ctx.db.query("attendance_visit_evidence")
            .withIndex("by_person", q => q.eq("person_id", row.person_id)).collect();
        return {
            person_id: row.person_id,
            first_timer: Boolean(row.first_timer),
            gave_tithe: Boolean(row.gave_tithe),
            made_salvation_decision: Boolean(row.made_salvation_decision),
            explicit_first_visit: evidence.some(e => e.service_id === service._id && e.kind === "explicit_first_visit"),
        };
    }));
    const contents = JSON.stringify([
        service._id, service.service_date, service.service_type, service.service_time, service.location,
        service.sermon_topic, service.sermon_speaker, authenticatedUser(ctx).can_view_confidential ? service.notes : null,
        service.total_attendance, service.guests_count, service.salvation_decisions, service.tithers_count,
        service.unnamed_attendance_count, service.unnamed_guests_count, service.unnamed_decisions_count, service.unnamed_tithers_count,
        photoIds.slice().sort(), attendanceData.map(row => JSON.stringify(row)).sort(),
    ]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
    const version = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return { attendanceData, version };
}

// Only the full editor needs this snapshot. Never put attendance flags or a
// digest of restricted giving data on the shared service list.
export const getForEdit = queryFor("services:getForEdit")({
    args: { id: v.id("services") },
    handler: async (ctx, { id }) => {
        if (!canViewGiving(authenticatedUser(ctx))) forbidden();
        const service = await ctx.db.get(id);
        if (!service) throw new ConvexError("Service not found");
        const photos = await servicePhotoReferences(ctx, id, true);
        return {
            service,
            photos: [
                ...(service.photos ?? []).map(url => ({ id: null, url })),
                ...photos.ids.map((id, index) => ({ id, url: photos.urls[index] })),
            ],
            ...await editRegister(ctx, service, photos.ids),
        };
    },
});

// Create a new service
export const create = mutationFor("services:create")({
    args: {
        service_date: v.string(),
        service_type: v.string(),
        service_time: v.optional(v.string()),
        location: v.optional(v.string()),
        sermon_topic: v.optional(v.string()),
        sermon_speaker: v.optional(v.string()),
        notes: v.optional(v.string()),
        total_attendance: v.optional(v.float64()),
        guests_count: v.optional(v.float64()),
        salvation_decisions: v.optional(v.float64()),
        tithers_count: v.optional(v.float64()),
        individuals: v.optional(v.array(v.string())),
        photos: v.optional(v.array(v.string())),
    },
    handler: async (ctx, args) => {
        validateServiceDate(args.service_date, args.service_type);
        if (args.total_attendance) actualDate(args.service_date);
        if (args.individuals?.length) throw new Error("Use record to save named attendance atomically");
        const id = await ctx.db.insert("services", { ...args, individuals: undefined, created_at: new Date().toISOString() });
        await reconcileServiceCounts(ctx, id, args);
        return await ctx.db.get(id);

    },
});

// Update a service
export const update = mutationFor("services:update")({
    args: {
        id: v.id("services"),
        service_date: v.optional(v.string()),
        service_type: v.optional(v.string()),
        service_time: v.optional(v.string()),
        location: v.optional(v.string()),
        sermon_topic: v.optional(v.string()),
        sermon_speaker: v.optional(v.string()),
        notes: v.optional(v.string()),
        total_attendance: v.optional(v.float64()),
        guests_count: v.optional(v.float64()),
        salvation_decisions: v.optional(v.float64()),
        tithers_count: v.optional(v.float64()),
        individuals: v.optional(v.array(v.string())),
        photos: v.optional(v.array(v.string())),
    },
    handler: async (ctx, args) => {
        const { id, ...updates } = args;
        if (updates.individuals) throw new Error("Use record to save named attendance atomically");
        const existing = await ctx.db.get(id);
        if (!existing) throw new ConvexError("Service not found");
        if (updates.service_date || updates.service_type) {
            validateServiceDate(updates.service_date ?? existing.service_date, updates.service_type ?? existing.service_type);
            if (updates.total_attendance ?? existing.total_attendance) actualDate(updates.service_date ?? existing.service_date);
        }
        const register = await prepareServiceCounts(ctx, id);
        await ctx.db.patch(id, { ...updates, updated_at: new Date().toISOString() });
        const rows = register.map(({person_id, first_timer, gave_tithe, made_salvation_decision}) => ({person_id, first_timer, gave_tithe, made_salvation_decision}));
        await syncServiceAttendance(ctx, id, rows, updates, register);
        return await ctx.db.get(id);

    },
});

// Record the service and its named attendance as one atomic operation.
// Aggregate headcounts remain authoritative because they may include unnamed attendees.
export const record = mutationFor("services:record")({
    args: {
        request_id: v.optional(v.string()),
        expectedRegisterVersion: v.optional(v.string()),
        id: v.optional(v.id("services")),
        service_date: v.string(),
        service_type: v.string(),
        service_time: v.optional(v.string()),
        location: v.optional(v.string()),
        sermon_topic: v.optional(v.string()),
        sermon_speaker: v.optional(v.string()),
        notes: v.optional(v.string()),
        total_attendance: v.float64(),
        guests_count: v.float64(),
        salvation_decisions: v.float64(),
        tithers_count: v.float64(),
        photos: v.optional(v.array(v.string())),
        photoIds: v.optional(v.array(v.id("service_photos"))),
        attendanceData: v.array(v.object({
            person_id: v.id("people"),
            made_salvation_decision: v.boolean(),
            gave_tithe: v.boolean(),
            first_timer: v.boolean(),
            explicit_first_visit: v.optional(v.boolean()),
        })),
    },
    handler: async (ctx, args) => {
        const { id, expectedRegisterVersion, attendanceData, photoIds = [], ...serviceData } = args;
        validateServiceDate(serviceData.service_date, serviceData.service_type);
        if (serviceData.total_attendance) actualDate(serviceData.service_date);
        if (!id && args.request_id) {
            const previous = await ctx.db.query("services").filter(q => q.eq(q.field("request_id"), args.request_id)).first();
            if (previous) return await enrichService(ctx, previous, await serviceRows(ctx, previous._id));
        }
        const existingPhotos = id ? await ctx.db.query("service_photos")
            .withIndex("by_service", q => q.eq("service_id", id)).collect() : [];
        // Older callers omit the version. The Services editor always supplies
        // one on edits, captured before the user changes selections or totals.
        if (expectedRegisterVersion !== undefined) {
            const current = id && await ctx.db.get(id);
            if (!current || (await editRegister(ctx, current, existingPhotos.map(p => p._id))).version !== expectedRegisterVersion) {
                throw new ConvexError("This service changed. Cancel and reopen the service to review the latest check-ins and totals before trying again.");
            }
        }
        let serviceId = id;
        const register = serviceId ? await prepareServiceCounts(ctx, serviceId) : undefined;
        if (serviceId) {
            await ctx.db.patch(serviceId, { ...serviceData, updated_at: new Date().toISOString() });
        } else serviceId = await ctx.db.insert("services", { ...serviceData, created_at: new Date().toISOString() });

        const incomingPhotoIds = new Set(photoIds.map(String));
        for (const photo of existingPhotos) {
            if (!incomingPhotoIds.has(String(photo._id))) {
                await ctx.storage.delete(photo.storage_id);
                await ctx.db.delete(photo._id);
            }
        }
        for (const photoId of photoIds) {
            const photo = await ctx.db.get(photoId);
            if (!photo) throw new Error("A selected service photo no longer exists.");
            if (photo.service_id && photo.service_id !== serviceId) {
                throw new Error("A service photo is already attached to another service.");
            }
            await ctx.db.patch(photoId, { service_id: serviceId });
        }
        await syncServiceAttendance(ctx, serviceId, attendanceData.map(({ explicit_first_visit, ...row }) => row), serviceData, register);
        // Confirmations only write evidence. Validate against the same final
        // register we return, after all attendance corrections have run.
        const attendance = await serviceRows(ctx, serviceId);
        if (attendanceData.some(row => row.explicit_first_visit)) {
            const byPerson = new Map(attendance.map(row => [row.person_id, row]));
            for (const row of attendanceData) {
                if (!row.explicit_first_visit) continue;
                const recorded = byPerson.get(row.person_id);
                if (!recorded) throw new Error("Record this person's attendance before confirming a first visit");
                await confirmExplicitFirstVisit(ctx, recorded);
            }
        }
        return await enrichService(ctx, await ctx.db.get(serviceId), attendance);

    },
});

// Delete a service
export const remove = mutationFor("services:remove")({
    args: { id: v.id("services") },
    handler: async (ctx, args) => {
        const photos = await ctx.db.query("service_photos")
            .withIndex("by_service", (q) => q.eq("service_id", args.id))
            .collect();
        for (const photo of photos) {
            await ctx.storage.delete(photo.storage_id);
            await ctx.db.delete(photo._id);
        }
        return await deleteGathering(ctx, { serviceId: args.id });

    },
});

// Get services by date range
export const getByDateRange = queryFor("services:getByDateRange")({
    args: { startDate: v.string(), endDate: v.string() },
    handler: async (ctx, args) => {
        // Use index for efficient date range filtering
        const services = await ctx.db
            .query("services")
            .withIndex("by_service_date", (q) =>
                q.gte("service_date", args.startDate).lte("service_date", args.endDate)
            )
            .collect();
        return services.sort(
            (a, b) =>
                new Date(b.service_date).getTime() - new Date(a.service_date).getTime()
        );
    },
});
