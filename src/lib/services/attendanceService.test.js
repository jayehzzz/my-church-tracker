import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { getConvexHttpClient, isDemoMode } from "$lib/convex.js";
import { mockAttendance } from "$lib/data/mockData.js";
import * as attendanceService from "./attendanceService.js";

vi.mock("$lib/convex.js", () => ({
  getConvexHttpClient: vi.fn(),
  isDemoMode: vi.fn(() => false),
  unavailableError: () => new Error("Backend unavailable"),
}));

const validId = "synthetic-att-123456";
const validServiceId = "synthetic-svc-123456";
const validPersonId = "synthetic-per-123456";
const client = { query: vi.fn(), mutation: vi.fn() };
let attendanceSnapshot;

beforeEach(() => {
  attendanceSnapshot = mockAttendance.map((row) => ({ ...row }));
  isDemoMode.mockReturnValue(false);
  getConvexHttpClient.mockReturnValue(client);
});

afterEach(() => {
  mockAttendance.splice(0, mockAttendance.length, ...attendanceSnapshot);
  vi.resetAllMocks();
});

describe("attendanceService (live Convex client)", () => {
  it("maps register rows on getAll and propagates live errors without falling back to demo data", async () => {
    client.query.mockResolvedValueOnce([{ _id: validId, service_id: validServiceId, person_id: validPersonId }]);
    const ok = await attendanceService.getAll();
    expect(ok).toEqual({
      data: [{ _id: validId, id: validId, service_id: validServiceId, person_id: validPersonId }],
      error: null,
    });
    expect(getFunctionName(client.query.mock.calls[0][0])).toBe("attendance:getRegisterRows");

    client.query.mockResolvedValueOnce(null);
    expect(await attendanceService.getAll()).toEqual({ data: [], error: null });

    const failure = new Error("Forbidden");
    client.query.mockRejectedValueOnce(failure);
    expect(await attendanceService.getAll()).toEqual({ data: null, error: failure });
  });

  it("falls back to demo rows on getAll error only when isDemoMode is true", async () => {
    isDemoMode.mockReturnValue(true);
    client.query.mockRejectedValueOnce(new Error("Offline"));
    const res = await attendanceService.getAll();
    expect(res.error).toBeNull();
    expect(res.data.length).toBe(mockAttendance.length);
  });

  it("forwards getById, getByService, getByPerson and rejects non-Convex IDs outside demo mode", async () => {
    expect((await attendanceService.getById("mock-1")).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getByService("short")).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getByPerson(null)).error.message).toBe("Backend unavailable");
    expect(client.query).not.toHaveBeenCalled();

    client.query
      .mockResolvedValueOnce({ _id: validId, present: true })
      .mockResolvedValueOnce([{ _id: validId, service_id: validServiceId }])
      .mockResolvedValueOnce([{ _id: validId, person_id: validPersonId }]);

    expect((await attendanceService.getById(validId)).data.id).toBe(validId);
    expect((await attendanceService.getByService(validServiceId)).data[0].id).toBe(validId);
    expect((await attendanceService.getByPerson(validPersonId)).data[0].id).toBe(validId);

    const err = new Error("Query failed");
    client.query.mockRejectedValueOnce(err).mockRejectedValueOnce(err).mockRejectedValueOnce(err);
    expect(await attendanceService.getById(validId)).toEqual({ data: null, error: err });
    expect(await attendanceService.getByService(validServiceId)).toEqual({ data: null, error: err });
    expect(await attendanceService.getByPerson(validPersonId)).toEqual({ data: null, error: err });
  });

  it("forwards create, update, remove, bulkCreate, syncAttendance, and getAttendanceHistory", async () => {
    client.mutation
      .mockResolvedValueOnce({ _id: validId, service_id: validServiceId })
      .mockResolvedValueOnce({ _id: validId, gave_tithe: true })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([validId])
      .mockResolvedValueOnce({ synced: 2, error: null });

    expect((await attendanceService.create({ service_id: validServiceId })).data.id).toBe(validId);
    expect((await attendanceService.update(validId, { gave_tithe: true })).data.gave_tithe).toBe(true);
    expect(await attendanceService.remove(validId)).toEqual({ error: null });
    expect(await attendanceService.bulkCreate([{ service_id: validServiceId }])).toEqual({ data: [validId], error: null });
    expect(await attendanceService.syncAttendance(validServiceId, [])).toEqual({ synced: 2, error: null });

    client.query
      .mockResolvedValueOnce({ [validPersonId]: true })
      .mockResolvedValueOnce(null);

    expect(await attendanceService.getAttendanceHistory([validPersonId], "2026-09-10")).toEqual({
      data: { [validPersonId]: true },
      error: null,
    });
    expect(client.query).toHaveBeenCalledWith(expect.anything(), {
      personIds: [validPersonId],
      beforeDate: "2026-09-10",
    });

    expect(await attendanceService.getAttendanceHistory([validPersonId])).toEqual({ data: {}, error: null });
    expect(client.query).toHaveBeenLastCalledWith(expect.anything(), { personIds: [validPersonId] });

    const err = new Error("Write rejected");
    client.mutation.mockRejectedValue(err);
    client.query.mockRejectedValueOnce(err);
    expect(await attendanceService.create({})).toEqual({ data: null, error: err });
    expect(await attendanceService.update(validId, {})).toEqual({ data: null, error: err });
    expect(await attendanceService.remove(validId)).toEqual({ error: err });
    expect(await attendanceService.bulkCreate([])).toEqual({ data: null, error: err });
    expect(await attendanceService.syncAttendance(validServiceId, [])).toEqual({ error: err });
    expect(await attendanceService.getAttendanceHistory([validPersonId])).toEqual({ data: null, error: err });
  });

  it("fails closed for every operation when disconnected outside demo mode", async () => {
    getConvexHttpClient.mockReturnValue(null);

    expect((await attendanceService.getAll()).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getById(validId)).error.message).toBe("Backend unavailable");
    expect((await attendanceService.create({})).error.message).toBe("Backend unavailable");
    expect((await attendanceService.update(validId, {})).error.message).toBe("Backend unavailable");
    expect((await attendanceService.remove(validId)).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getByService(validServiceId)).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getByPerson(validPersonId)).error.message).toBe("Backend unavailable");
    expect((await attendanceService.bulkCreate([])).error.message).toBe("Backend unavailable");
    expect((await attendanceService.syncAttendance(validServiceId, [])).error.message).toBe("Backend unavailable");
    expect((await attendanceService.getAttendanceHistory([validPersonId])).error.message).toBe("Backend unavailable");
  });
});

describe("attendanceService (demo mode)", () => {
  beforeEach(() => {
    getConvexHttpClient.mockReturnValue(null);
    isDemoMode.mockReturnValue(true);
  });

  it("supports reading, creating, updating, bulk creating, syncing, removing, and checking history", async () => {
    const initial = await attendanceService.getAll();
    expect(initial.error).toBeNull();
    expect(initial.data.length).toBeGreaterThan(0);

    const sample = initial.data[0];
    expect((await attendanceService.getById(sample.id)).data.id).toBe(sample.id);
    expect((await attendanceService.getById("non-existent")).data).toBeNull();
    expect((await attendanceService.getByService(sample.service_id)).data.length).toBeGreaterThan(0);
    expect((await attendanceService.getByPerson(sample.person_id)).data.length).toBeGreaterThan(0);

    const created = await attendanceService.create({ service_id: "svc-demo", person_id: "per-demo" });
    expect(created.error).toBeNull();
    expect(created.data.id).toMatch(/^mock-/);

    const updated = await attendanceService.update(created.data.id, { gave_tithe: true });
    expect(updated.error).toBeNull();
    expect(updated.data.gave_tithe).toBe(true);
    expect((await attendanceService.update("missing-id", { gave_tithe: true })).error.message).toMatch(/not found/i);

    const bulk = await attendanceService.bulkCreate([
      { service_id: "svc-demo", person_id: "per-bulk-1" },
      { service_id: "svc-demo", person_id: "per-bulk-2" },
    ]);
    expect(bulk.data).toHaveLength(2);

    const history = await attendanceService.getAttendanceHistory(["per-bulk-1", "never-attended"]);
    expect(history).toEqual({
      data: { "per-bulk-1": true, "never-attended": false },
      error: null,
    });

    expect(await attendanceService.syncAttendance("svc-demo", [])).toEqual({ error: null });
    expect(await attendanceService.remove(created.data.id)).toEqual({ error: null });
    expect((await attendanceService.getById(created.data.id)).data).toBeNull();
  });
});
