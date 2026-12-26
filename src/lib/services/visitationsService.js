import { requestTimeout } from "./requestTimeout.js";
import { api } from "../../../convex/_generated/api.js";
import {
  mockVisitations,
  getVisitationsByPerson as getMockVisitationsByPerson,
} from "../data/mockData.js";
import { getConvexHttpClient as getClient, isDemoMode, unavailableError } from "$lib/convex.js";

const unavailable = () => ({ data: null, error: unavailableError() });

function isConvexId(id) {
  if (!id || typeof id !== "string") return false;
  if (id.startsWith("mock-") || id.length < 15) return false;
  return /^[0-9a-z_-]{15,}$/i.test(id);
}

const withTimeout = requestTimeout(3500, () => new DOMException("Convex request timed out", "TimeoutError"));

// Helper to map _id to id for consistent frontend usage
function mapDoc(doc) {
  if (!doc) return null;
  return { ...doc, id: doc._id || doc.id };
}

// Helper to remove null/undefined values - Convex expects undefined (absent) not null
function cleanData(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([_, v]) => v !== null && v !== undefined && v !== '')
  );
}

export async function getAll() {
  const client = getClient();
  if (!client) {
    return isDemoMode() ? { data: mockVisitations.map(mapDoc), error: null } : unavailable();
  }

  try {
    const data = await withTimeout(client.query(api.visitations.getAll), 3500);
    return { data: data ? data.map(mapDoc) : [], error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function getById(id) {
  const client = getClient();
  if (!client || !isConvexId(id)) {
    if (!isDemoMode()) return unavailable();
    const mock = mockVisitations.find(v => String(v.id) === String(id));
    return { data: mock ? mapDoc(mock) : null, error: null };
  }

  try {
    const data = await withTimeout(client.query(api.visitations.getById, { id }), 2500);
    return { data: mapDoc(data), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function create(visitationData) {
  if (isDemoMode()) return { data: null, error: new Error("Connected attendance and care recording requires the live backend. Demo records are read-only.") };
  const client = getClient();
  const linkedIds = [
    visitationData.person_id,
    visitationData.visited_by_id,
    visitationData.source_task_id,
  ].filter(Boolean);
  if (!client || linkedIds.some((id) => !isConvexId(id))) {
    return unavailable();
  }

  try {
    const data = await withTimeout(client.mutation(api.visitations.create, cleanData(visitationData)), 5000);
    return { data: mapDoc(data), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function update(id, visitationData) {
  if (isDemoMode()) return { data: null, error: new Error("Connected attendance and care recording requires the live backend. Demo records are read-only.") };
  const client = getClient();
  if (!client || !isConvexId(id)) {
    return unavailable();
  }

  try {
    const data = await withTimeout(client.mutation(api.visitations.update, { id, ...cleanData(visitationData), ...(visitationData.notes !== undefined ? { notes: visitationData.notes } : {}) }), 5000);
    return { data: mapDoc(data), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function remove(id) {
  if (isDemoMode()) return { data: null, error: new Error("Connected attendance and care recording requires the live backend. Demo records are read-only.") };
  const client = getClient();
  if (!client || !isConvexId(id)) {
    return { error: unavailableError() };
  }

  try {
    await withTimeout(client.mutation(api.visitations.remove, { id }), 5000);
    return { error: null };
  } catch (error) {
    return { error };
  }
}

export async function getByPerson(personId) {
  const client = getClient();
  if (!client || !isConvexId(personId)) {
    if (!isDemoMode()) return unavailable();
    const filtered = getMockVisitationsByPerson(personId);
    return { data: filtered.map(mapDoc), error: null };
  }

  try {
    const data = await withTimeout(client.query(api.visitations.getByPerson, { personId }), 2500);
    return { data: data ? data.map(mapDoc) : [], error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function getRequiringFollowUp() {
  const client = getClient();
  if (!client) {
    if (!isDemoMode()) return unavailable();
    const crm = await import("$lib/services/followUpCrmService.js");
    const dashboard = await crm.getDashboard();
    const openTaskIds = new Set([
      ...(dashboard.data?.tasks || []),
      ...(dashboard.data?.member_care_tasks || []),
    ].map((task) => String(task._id || task.id)));
    const filtered = mockVisitations.filter((visit) =>
      visit.follow_up_required
      && (!visit.next_task_id || openTaskIds.has(String(visit.next_task_id))),
    );
    return { data: filtered.map(mapDoc), error: null };
  }

  try {
    const data = await withTimeout(client.query(api.visitations.getRequiringFollowUp), 3500);
    return { data: data ? data.map(mapDoc) : [], error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export async function getByDateRange(startDate, endDate) {
  const client = getClient();
  if (!client) {
    if (!isDemoMode()) return unavailable();
    const filtered = mockVisitations.filter(v => v.visit_date >= startDate && v.visit_date <= endDate);
    return { data: filtered.map(mapDoc), error: null };
  }

  try {
    const data = await withTimeout(client.query(api.visitations.getByDateRange, { startDate, endDate }), 3500);
    return { data: data ? data.map(mapDoc) : [], error: null };
  } catch (error) {
    return { data: null, error };
  }
}
