import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import MeetingForm from "./MeetingForm.svelte";
import * as meetings from "$lib/services/meetingsService";

vi.mock("$lib/services/meetingsService", () => ({ getForEdit: vi.fn(), record: vi.fn() }));
vi.mock("svelte/transition", () => ({ fade: () => ({}), fly: () => ({}), scale: () => ({}) }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("MeetingForm regular expectations", () => {
  it("preloads the programme expectation list without recording attendance until explicitly selected", async () => {
    const program = {
      id: "program-basonta",
      name: "Media Basonta",
      meeting_type: "basonta",
      category: "other",
      default_format: "in_person",
      member_ids: ["person-1", "person-2"],
    };
    const people = [
      { id: "person-1", first_name: "Ama", last_name: "Mensah", member_status: "member" },
      { id: "person-2", first_name: "Kojo", last_name: "Owusu", member_status: "leader" },
      { id: "person-3", first_name: "Esi", last_name: "Boateng", member_status: "member" },
    ];

    const { getByRole, getByText } = render(MeetingForm, {
      props: {
        isOpen: true,
        programs: [program],
        people,
        meetings: [],
        initialProgramId: program.id,
      },
    });

    await fireEvent.click(getByRole("button", { name: /2\. Attendance/ }));

    expect(getByRole("button", { name: "Expected (2)" })).toBeDefined();
    expect(getByText(/preloaded here each time/i)).toBeDefined();
    expect(getByText("0 total attendance")).toBeDefined();

    await fireEvent.click(getByRole("button", { name: "Mark expected present" }));

    expect(getByText("2 total attendance")).toBeDefined();
  });

  it("requires confirmation of unmarked regulars before completing attendance", async () => {
    const onsave = vi.fn();
    const { getByRole, getByText } = render(MeetingForm, { props: {
      isOpen: true, programs: [{ id: "program-1", name: "Eastside Bacenta", meeting_type: "bacenta", default_format: "in_person", member_ids: ["person-1"] }],
      people: [{ id: "person-1", first_name: "Ama", last_name: "Mensah", member_status: "guest" }],
      initialProgramId: "program-1", onsave,
    } });
    await fireEvent.click(getByRole("button", { name: /2\. Attendance/ }));
    expect(getByText(/1 regular people not marked present/)).toBeDefined();
    await fireEvent.click(getByRole("button", { name: "Save attendance" }));
    expect(getByText(/Confirm the regular people/)).toBeDefined();
    expect(onsave).not.toHaveBeenCalled();
    await fireEvent.click(getByRole("button", { name: "Absent · mark excused" }));
    expect(getByRole("button", { name: "Excused ✓" })).toBeDefined();
  });
});

describe("editing a dated meeting", () => {
  const meeting = { id: "a", title: "Old title", meeting_date: "2026-08-01", unnamed_guests_count: 99 };
  const snapshot = (id = "a") => ({
    meeting: { _id: id, title: "Training", meeting_type: "training", meeting_date: "2026-09-05",
      unnamed_guests_count: 2, status: "completed" },
    people: [{ id: "guest", first_name: "Recent", last_name: "Arrival", member_status: "guest" }],
    attendanceData: [{ person_id: "guest", first_timer: true, status: "present" }],
    expectedIds: [], version: "version-" + id,
  });
  const open = () => render(MeetingForm, { isOpen: true, meeting, people: [] });
  const save = view => view.getByRole("button", { name: "Save attendance" });

  it("requires explicit review before removing missing profiles from this meeting", async () => {
    meetings.getForEdit.mockResolvedValue({ data: { ...snapshot(), missingProfiles: { count: 2, present: 1 } } });
    meetings.record.mockResolvedValue({ data: {} });
    const view = open();
    const confirm = await view.findByRole("checkbox", { name: /remove.*this meeting/i });
    expect(view.getByText(/2 missing profiles.*1 marked present/i)).toBeVisible();
    expect(save(view)).toBeDisabled();
    await fireEvent.submit(confirm.closest("form"));
    expect(meetings.record).not.toHaveBeenCalled();
    await fireEvent.click(confirm);
    await fireEvent.click(save(view));
    expect(meetings.record).toHaveBeenCalledWith(expect.objectContaining({
      expectedRegisterVersion: "version-a", removeMissingProfiles: true,
    }));
  });

  it("opens from one current snapshot, keeps the draft on conflict and never silently rebases it", async () => {
    meetings.getForEdit.mockResolvedValue({ data: snapshot() });
    meetings.record.mockResolvedValue({ error: { data: "This meeting changed. Cancel and reopen it." } });
    const view = open();
    expect(await view.findByRole("checkbox", { name: /Recent Arrival/ })).toBeChecked();
    expect(view.getByText("3 total attendance")).toBeInTheDocument();
    await fireEvent.input(view.getByLabelText("Unnamed non-members"), { target: { value: "4" } });
    await fireEvent.click(save(view));
    expect(await view.findByRole("alert")).toHaveTextContent(/meeting changed/i);
    expect(view.getByLabelText("Unnamed non-members")).toHaveValue(4);
    expect(meetings.record).toHaveBeenCalledWith(expect.objectContaining({
      id: "a", expectedRegisterVersion: "version-a", title: "Training", meeting_date: "2026-09-05",
      unnamed_guests_count: 4, attendanceData: [{ person_id: "guest", first_timer: true, status: "present" }],
    }));
    expect(meetings.getForEdit).toHaveBeenCalledTimes(1);
  });

  it("blocks pending and failed loads, then enables a full retry", async () => {
    let reject;
    meetings.getForEdit.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ data: snapshot() });
    const view = open();
    expect(save(view)).toBeDisabled();
    await fireEvent.submit(view.container.ownerDocument.querySelector('[role="dialog"] form'));
    expect(meetings.record).not.toHaveBeenCalled();
    reject(new Error("offline"));
    expect(await view.findByRole("alert")).toHaveTextContent(/could not load/i);
    expect(save(view)).toBeDisabled();
    await fireEvent.click(view.getByRole("button", { name: "Retry loading register" }));
    await waitFor(() => expect(save(view)).toBeEnabled());
    expect(view.getByText("3 total attendance")).toBeInTheDocument();
  });

  it.each([
    ["wrong meeting", snapshot("b")],
    ["blank version", { ...snapshot(), version: " " }],
    ["missing attendance", { ...snapshot(), attendanceData: null }],
    ["unknown status", { ...snapshot(), attendanceData: [{ person_id: "guest", status: "unknown" }] }],
    ["partial roster", { ...snapshot(), people: [] }],
  ])("fails closed on a %s", async (_, data) => {
    meetings.getForEdit.mockResolvedValue({ data });
    const view = open();
    expect(await view.findByRole("alert")).toHaveTextContent(/could not load/i);
    expect(save(view)).toBeDisabled();
    expect(meetings.record).not.toHaveBeenCalled();
  });

  it("ignores the delayed response for a previous meeting", async () => {
    let complete;
    meetings.getForEdit.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
      .mockResolvedValueOnce({ data: snapshot("b") });
    const view = open();
    await view.rerender({ meeting: { _id: "b" } });
    const field = await view.findByLabelText("Unnamed non-members");
    await fireEvent.input(field, { target: { value: "7" } });
    complete({ data: snapshot() });
    await view.rerender({ programs: [{ id: "new-program" }] });
    expect(view.getByLabelText("Unnamed non-members")).toHaveValue(7);
    meetings.record.mockResolvedValue({ data: {} });
    await fireEvent.click(save(view));
    expect(meetings.record).toHaveBeenCalledWith(expect.objectContaining({
      id: "b", expectedRegisterVersion: "version-b", unnamed_guests_count: 7,
    }));
  });
});
