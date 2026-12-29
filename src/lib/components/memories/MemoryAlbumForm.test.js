import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import * as memoriesService from "$lib/services/memoriesService.js";
import MemoryAlbumForm from "./MemoryAlbumForm.svelte";

vi.mock("$lib/services/memoriesService.js", () => ({
  upload: vi.fn(),
  save: vi.fn(),
  discardPending: vi.fn(),
}));

const services = [{ id: "svc-1", service_date: "2026-09-06", sermon_topic: "Faith in Action" }];
const meetings = [{ id: "mtg-1", meeting_date: "2026-09-09", title: "Midweek Prayer", meeting_type: "acts_prayer" }];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-15T12:00:00Z"));
  URL.revokeObjectURL = vi.fn();
  memoriesService.upload.mockImplementation(async (file, { onProgress } = {}) => {
    onProgress?.(50);
    onProgress?.(100);
    return {
      data: {
        id: `media-${file.name}`,
        type: file.type.startsWith("video/") ? "video" : "photo",
        url: `blob:synthetic/${file.name}`,
        filename: file.name,
        isNew: true,
      },
      error: null,
    };
  });
  memoriesService.save.mockResolvedValue({ data: { id: "album-1", title: "Harvest Sunday" }, error: null });
  memoriesService.discardPending.mockResolvedValue({ error: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("MemoryAlbumForm", () => {
  it("validates missing title, date, and media before submitting", async () => {
    const view = render(MemoryAlbumForm, { services, meetings });
    const form = view.container.querySelector("form");

    // Empty title
    await fireEvent.submit(form);
    expect(view.getByRole("alert")).toHaveTextContent("Give this memory a title.");

    // Missing date
    await fireEvent.input(view.getByLabelText("Album title"), { target: { value: "Summer Outing" } });
    await fireEvent.input(view.getByLabelText("Date"), { target: { value: "" } });
    await fireEvent.submit(form);
    expect(view.getByRole("alert")).toHaveTextContent("Choose the date this happened.");

    // Missing media
    await fireEvent.input(view.getByLabelText("Date"), { target: { value: "2026-09-15" } });
    await fireEvent.submit(form);
    expect(view.getByRole("alert")).toHaveTextContent("Add at least one photo or video.");
    expect(memoriesService.save).not.toHaveBeenCalled();
  });

  it("uploads photos and videos, reorders media, chooses cover, submits album, and revokes blob URLs", async () => {
    const onsaved = vi.fn();
    const view = render(MemoryAlbumForm, { services, meetings, onsaved });

    await fireEvent.input(view.getByLabelText("Album title"), { target: { value: "  Harvest Sunday  " } });
    await fireEvent.input(view.getByLabelText(/Location/i), { target: { value: "  Main Hall  " } });
    await fireEvent.change(view.getByLabelText("Category"), { target: { value: "celebration" } });
    await fireEvent.change(view.getByLabelText("Who can see it"), { target: { value: "leaders" } });
    await fireEvent.change(view.getByLabelText(/Related gathering/i), { target: { value: "service:svc-1" } });
    await fireEvent.input(view.getByLabelText(/Remembering the day/i), {
      target: { value: "  Joyful gathering  " },
    });

    const fileInput = view.container.querySelector('input[type="file"]');
    const photo = new File(["img"], "photo1.jpg", { type: "image/jpeg" });
    const video = new File(["vid"], "clip.mp4", { type: "video/mp4" });
    await fireEvent.change(fileInput, { target: { files: [photo, video] } });

    await waitFor(() => expect(memoriesService.upload).toHaveBeenCalledTimes(2));
    expect(view.getByText("photo1.jpg")).toBeInTheDocument();
    expect(view.getByText("clip.mp4")).toBeInTheDocument();

    // Add caption and move clip.mp4 earlier
    await fireEvent.input(view.getByLabelText("Caption for clip.mp4"), {
      target: { value: "  Worship highlight  " },
    });
    const moveEarlierBtns = view.getAllByRole("button", { name: "Move earlier" });
    await fireEvent.click(moveEarlierBtns[1]);

    // Make clip.mp4 the album cover
    await fireEvent.click(view.getByLabelText("Use clip.mp4 as album cover"));

    await fireEvent.click(view.getByRole("button", { name: "Create album" }));
    await waitFor(() =>
      expect(memoriesService.save).toHaveBeenCalledWith({
        title: "Harvest Sunday",
        eventDate: "2026-09-15",
        location: "Main Hall",
        category: "celebration",
        reflection: "Joyful gathering",
        visibility: "leaders",
        serviceId: "svc-1",
        meetingId: undefined,
        coverMediaId: "media-clip.mp4",
        media: [
          { id: "media-clip.mp4", caption: "Worship highlight" },
          { id: "media-photo1.jpg", caption: undefined },
        ],
      }),
    );
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(onsaved).toHaveBeenCalledWith({ id: "album-1", title: "Harvest Sunday" });
  });

  it("handles upload failures, pending media removal errors, cancel cleanup, and edit save errors", async () => {
    const oncancel = vi.fn();
    const existingAlbum = {
      id: "alb-existing",
      sourceType: "album",
      title: "Prayer Night",
      eventDate: "2026-09-09",
      meetingId: "mtg-1",
      category: "service",
      visibility: "private",
      media: [{ id: "saved-1", type: "photo", url: "https://example.org/p1.jpg", filename: "p1.jpg" }],
    };

    const view = render(MemoryAlbumForm, { album: existingAlbum, services, meetings, oncancel });
    expect(view.getByRole("button", { name: "Save changes" })).toBeInTheDocument();

    // Failed upload surfaces error
    memoriesService.upload.mockResolvedValueOnce({ data: null, error: new Error("File too large") });
    const fileInput = view.container.querySelector('input[type="file"]');
    await fireEvent.change(fileInput, {
      target: { files: [new File(["x"], "huge.jpg", { type: "image/jpeg" })] },
    });
    expect(await view.findByRole("alert")).toHaveTextContent("File too large");

    // Upload a new file, then remove it when discardPending fails
    await fireEvent.change(fileInput, {
      target: { files: [new File(["y"], "temp.jpg", { type: "image/jpeg" })] },
    });
    await waitFor(() => expect(view.getByText("temp.jpg")).toBeInTheDocument());

    memoriesService.discardPending.mockResolvedValueOnce({ error: new Error("Storage busy") });
    const removeBtns = view.getAllByRole("button", { name: "Remove media" });
    await fireEvent.click(removeBtns[1]);
    expect(await view.findByRole("alert")).toHaveTextContent("could not be cleaned up yet");

    // Save error keeps form open
    memoriesService.save.mockResolvedValueOnce({ data: null, error: new Error("Permission denied") });
    await fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    expect(await view.findByRole("alert")).toHaveTextContent("Permission denied");

    // Upload another pending item and cancel -> cleans up pending upload and calls oncancel
    await fireEvent.change(fileInput, {
      target: { files: [new File(["z"], "pending.jpg", { type: "image/jpeg" })] },
    });
    await waitFor(() => expect(view.getByText("pending.jpg")).toBeInTheDocument());

    await fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(memoriesService.discardPending).toHaveBeenCalledWith("media-pending.jpg"));
    expect(oncancel).toHaveBeenCalledTimes(1);
  });
});
