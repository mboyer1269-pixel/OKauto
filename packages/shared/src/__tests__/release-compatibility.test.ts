import { describe, expect, it } from "vitest";
import { createSyncSourceSchema, updateSyncSourceSchema, canonicalMarketplaceListingFields } from "../index";

describe("feed configuration", () => {
  it("applies defaults on create only", () => {
    expect(createSyncSourceSchema.parse({ name: "Test", url: "https://example.org" }))
      .toMatchObject({ adapter: "generic", intervalMinutes: 60 });
    expect(updateSyncSourceSchema.parse({ isActive: false })).toEqual({ isActive: false });
  });
});

describe("listing identity", () => {
  it.each([
    "http://www.facebook.com/marketplace/item/123/",
    "https://www.facebook.com/marketplace/item/123abc",
    "https://www.facebook.com/marketplace/item/123/another",
    "https://www.facebook.com:9000/marketplace/item/123",
  ])("rejects %s", (url) => {
    expect(canonicalMarketplaceListingFields(url)).toBeNull();
  });
});
