import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, apiOrigin, sessionKeys } from "../suivia-api";

const settings = { apiKey: "synthetic", apiUrl: "https://suivia.ca" };
const path = "/api/v1/extension/events";
afterEach(() => vi.unstubAllGlobals());

describe("Suivia API", () => {
  it("accepts a Suivia origin with a trailing slash and local development", () => {
    expect(apiOrigin(" https://demo.suivia.ca/ ")).toBe("https://demo.suivia.ca");
    expect(apiOrigin("http://localhost:3000/")).toBe("http://localhost:3000");
  });

  it.each([
    "https://unrelated.example", "https://suivia.ca.example", "http://suivia.ca",
    "https://demo.suivia.ca:444/", "https://user@suivia.ca/", "https://suivia.ca/path", "",
  ])("never sends a key to %s", async (apiUrl) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(apiFetch(path, { ...settings, apiUrl })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses redirects and cross-origin paths, omits browser cookies", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await expect(apiFetch("//elsewhere.test" + path, settings)).rejects.toThrow();
    await apiFetch(path, settings);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(settings.apiUrl + path,
      expect.objectContaining({ credentials: "omit", redirect: "error" }));
    expect(fetch.mock.calls[0][1].headers.get("X-API-Key")).toBe(settings.apiKey);
  });

  it("clears a rejected session but preserves a newer connection", async () => {
    const get = vi.fn().mockResolvedValueOnce({ ...settings, apiKey: "replacement" })
      .mockResolvedValueOnce(settings);
    const remove = vi.fn();
    vi.stubGlobal("chrome", { storage: { local: { get, remove } } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 401 })));
    await apiFetch(path, settings);
    expect(remove).not.toHaveBeenCalled();
    await apiFetch(path, settings);
    expect(remove).toHaveBeenCalledWith(sessionKeys);
  });
});
