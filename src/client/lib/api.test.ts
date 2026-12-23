import { describe, it, expect, vi, afterEach } from "vitest";
import { api, ApiError } from "./api.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("api client resilience", () => {
  it("deduplicates simultaneous identical GET requests", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200 })
    );

    const [a, b, c] = await Promise.all([
      api.get("/api/test-dedup"),
      api.get("/api/test-dedup"),
      api.get("/api/test-dedup"),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.data).toEqual({ ok: true });
    expect(b.data).toEqual({ ok: true });
    expect(c.data).toEqual({ ok: true });
  });

  it("retries safe GET requests on transient 503 and succeeds", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: false }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { recovered: true } }), { status: 200 }));

    const res = await api.get<{ recovered: boolean }>("/api/test-retry-get");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.data.recovered).toBe(true);
  });

  it("NEVER retries non-idempotent POST writes on 503 and returns clear unsaved message", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ success: false }), { status: 503 }));

    await expect(api.post("/api/test-no-retry-post", { x: 1 })).rejects.toSatisfy((err: unknown) => {
      return err instanceof ApiError && err.status === 503 && /could not be saved/i.test(err.message);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
