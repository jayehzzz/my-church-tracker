import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { getConvexHttpClient, isDemoMode } from "$lib/convex.js";
import * as memoriesService from "./memoriesService.js";
import {
  MAX_MEMORY_PHOTO_BYTES,
  MAX_MEMORY_VIDEO_BYTES,
  validateMemoryFile,
} from "./memoriesService.js";

vi.mock("$lib/convex.js", () => ({
  getConvexHttpClient: vi.fn(),
  isDemoMode: vi.fn(() => false),
  unavailableError: () => new Error("Backend unavailable"),
}));

const file = (type, size, name = "memory.jpg") => ({ name, type, size });
const client = { query: vi.fn(), mutation: vi.fn() };
const OriginalXHR = globalThis.XMLHttpRequest;

beforeEach(() => {
  isDemoMode.mockReturnValue(false);
  getConvexHttpClient.mockReturnValue(client);
  URL.createObjectURL = vi.fn(() => "blob:memory-preview");
});

afterEach(() => {
  globalThis.XMLHttpRequest = OriginalXHR;
  vi.resetAllMocks();
});

describe("memory media validation", () => {
  it("accepts supported photos and videos within their separate limits", () => {
    expect(validateMemoryFile(file("image/webp", MAX_MEMORY_PHOTO_BYTES))).toBeNull();
    expect(validateMemoryFile(file("video/mp4", MAX_MEMORY_VIDEO_BYTES))).toBeNull();
    expect(validateMemoryFile(file("video/quicktime", 20))).toBeNull();
  });

  it("rejects missing, unsupported, and oversized files", () => {
    expect(validateMemoryFile(null).message).toMatch(/Choose a photo or video/);
    expect(validateMemoryFile(file("image/gif", 20)).message).toMatch(/JPEG/);
    expect(validateMemoryFile(file("image/jpeg", MAX_MEMORY_PHOTO_BYTES + 1)).message).toMatch(/10 MB/);
    expect(validateMemoryFile(file("video/webm", MAX_MEMORY_VIDEO_BYTES + 1)).message).toMatch(/50 MB/);
  });
});

describe("memoriesService demo mode and disconnected guards", () => {
  it("returns demo albums in demo mode and blocks writes cleanly", async () => {
    isDemoMode.mockReturnValue(true);
    const list = await memoriesService.getAll();
    expect(list.error).toBeNull();
    expect(Array.isArray(list.data)).toBe(true);

    expect((await memoriesService.upload(file("image/jpeg", 100))).error.message).toMatch(/disabled in the local demo/i);
    expect((await memoriesService.save({ title: "Demo" })).error.message).toMatch(/read-only in the local demo/i);
    expect((await memoriesService.remove("alb-1")).error.message).toMatch(/read-only in the local demo/i);
    expect(await memoriesService.discardPending("med-1")).toEqual({ error: null });
  });

  it("fails closed when disconnected outside demo mode", async () => {
    getConvexHttpClient.mockReturnValue(null);
    expect((await memoriesService.getAll()).error.message).toBe("Backend unavailable");
    expect((await memoriesService.save({ title: "X" })).error.message).toBe("Backend unavailable");
    expect((await memoriesService.discardPending("med-1")).error.message).toBe("Backend unavailable");
    expect((await memoriesService.remove("alb-1")).error.message).toBe("Backend unavailable");
  });
});

describe("memoriesService live Convex operations and XHR upload", () => {
  it("loads albums, creates/updates albums, discards pending media, and removes albums", async () => {
    client.query.mockResolvedValueOnce([{ id: "alb-1", title: "Easter" }]);
    expect(await memoriesService.getAll()).toEqual({ data: [{ id: "alb-1", title: "Easter" }], error: null });
    expect(getFunctionName(client.query.mock.calls[0][0])).toBe("memories:getAll");

    client.mutation
      .mockResolvedValueOnce({ id: "alb-new" })
      .mockResolvedValueOnce({ id: "alb-1" })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    expect(await memoriesService.save({ title: "New Album" })).toEqual({ data: { id: "alb-new" }, error: null });
    expect(getFunctionName(client.mutation.mock.calls[0][0])).toBe("memories:create");

    expect(await memoriesService.save({ id: "alb-1", title: "Updated" })).toEqual({ data: { id: "alb-1" }, error: null });
    expect(getFunctionName(client.mutation.mock.calls[1][0])).toBe("memories:update");

    expect(await memoriesService.discardPending("med-1")).toEqual({ error: null });
    expect(await memoriesService.remove("alb-1")).toEqual({ error: null });
  });

  it("uploads via XHR with progress reporting and handles storage errors", async () => {
    function makeMockXHR({ status = 200, responseText = '{"storageId":"st-1"}', triggerError = false } = {}) {
      return class MockXHR {
        constructor() {
          this.upload = {};
          this.status = status;
          this.responseText = responseText;
        }
        open() {}
        setRequestHeader() {}
        send() {
          this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
          if (triggerError) this.onerror?.();
          else this.onload?.();
        }
      };
    }

    globalThis.XMLHttpRequest = makeMockXHR();
    client.mutation
      .mockResolvedValueOnce("https://upload.example.test/slot")
      .mockResolvedValueOnce({ id: "med-1", type: "photo" });

    const progress = [];
    const ok = await memoriesService.upload(file("image/png", 1024, "pic.png"), {
      onProgress: (v) => progress.push(v),
    });
    expect(ok).toEqual({
      data: { id: "med-1", type: "photo", url: "blob:memory-preview", filename: "pic.png", isNew: true },
      error: null,
    });
    expect(progress).toEqual([0, 50, 100]);

    // Missing storageId
    globalThis.XMLHttpRequest = makeMockXHR({ responseText: "{}" });
    client.mutation.mockResolvedValueOnce("https://upload.example.test/slot");
    expect((await memoriesService.upload(file("image/png", 1024))).error.message).toMatch(/file reference/i);

    // Invalid JSON response
    globalThis.XMLHttpRequest = makeMockXHR({ responseText: "not-json" });
    client.mutation.mockResolvedValueOnce("https://upload.example.test/slot");
    expect((await memoriesService.upload(file("image/png", 1024))).error.message).toMatch(/invalid upload response/i);

    // HTTP 500 rejection
    globalThis.XMLHttpRequest = makeMockXHR({ status: 500 });
    client.mutation.mockResolvedValueOnce("https://upload.example.test/slot");
    expect((await memoriesService.upload(file("image/png", 1024))).error.message).toMatch(/rejected the upload/i);

    // Network error
    globalThis.XMLHttpRequest = makeMockXHR({ triggerError: true });
    client.mutation.mockResolvedValueOnce("https://upload.example.test/slot");
    expect((await memoriesService.upload(file("image/png", 1024))).error.message).toMatch(/could not reach storage/i);
  });
});
