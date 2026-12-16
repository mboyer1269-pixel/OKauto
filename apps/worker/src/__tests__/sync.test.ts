import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { prisma } from "@okauto/database";
import { isVinSourcedField } from "@okauto/shared";
import { runSyncSource } from "../sync.js";
import { processVinDecodeBatch } from "../vin-decode.js";

describe("runSyncSource", () => {
  let orgId: string;
  let sourceId: string;
  const testVin = "TESTSYNC123456789";

  beforeEach(async () => {
    const org = await prisma.organization.findFirst({
      where: { slug: "demo-motors" },
    });
    orgId = org!.id;

    const source = await prisma.syncSource.create({
      data: {
        organizationId: orgId,
        name: "Test Sync",
        url: "https://mock.test/inventory.json",
        adapter: "generic",
        isActive: true,
        intervalMinutes: 60,
      },
    });
    sourceId = source.id;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              price: 25000,
              mileage: 1000,
              photos: ["https://example.com/car.jpg"],
            },
          ]),
      }),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await prisma.vehiclePhoto.deleteMany({
      where: { vehicle: { vin: testVin, organizationId: orgId } },
    });
    await prisma.vehicle.deleteMany({
      where: { vin: testVin, organizationId: orgId },
    });
    await prisma.notification.deleteMany({
      where: { metadata: { path: ["vin"], equals: testVin } },
    });
    await prisma.syncSource.deleteMany({ where: { id: sourceId } });
  });

  it("syncs vehicles from JSON feed", async () => {
    const result = await runSyncSource(sourceId);
    expect(result.synced).toBe(1);
    expect(result.errors).toBe(0);

    const vehicle = await prisma.vehicle.findFirst({
      where: { vin: testVin, organizationId: orgId },
      include: { photos: true },
    });
    expect(vehicle?.make).toBe("Test");
    expect(vehicle?.photos.length).toBe(1);
    expect(vehicle?.syncSourceId).toBe(sourceId);

    const source = await prisma.syncSource.findUnique({
      where: { id: sourceId },
    });
    expect(source?.lastSyncStatus).toBe("success");
  });

  it("imports current D2C displayed prices, refreshes them and preserves a known price when absent", async () => {
    await prisma.syncSource.update({ where: { id: sourceId }, data: {
      adapter: "d2c", url: "https://mock.test/inventory.html",
    } });
    await prisma.vehicle.create({ data: {
      organizationId: orgId, syncSourceId: sourceId, vin: testVin, price: null,
      photos: { create: [
        { url: "https://mock.test/1.jpg", sortOrder: 0 },
        { url: "https://mock.test/2.jpg", sortOrder: 1 },
      ] },
    } });
    const filter = Buffer.from(JSON.stringify({ url: "/inventory-q0.html", basic: { fltPageId: [0, 36] } })).toString("base64");
    let priceHtml = '<span class="dollarsigned p-base format-price">51&nbsp;995</span>';
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(
      url.includes("filterid=") ? "<ul></ul>" : `
        <input id="filterid" value="${filter}">
        <li class="carBoxWrapper" data-carid="123">
          <input name="vehicledata" data-vin="${testVin}" data-carid="123">
          <div class="carPrice">${priceHtml}</div>
        </li>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    )));

    expect((await runSyncSource(sourceId)).errors).toBe(0);
    const findVehicle = () => prisma.vehicle.findUniqueOrThrow({ where: {
      organizationId_vin: { organizationId: orgId, vin: testVin },
    } });
    expect(Number((await findVehicle()).price)).toBe(51995);
    priceHtml = '<span class="p-base">49 995</span><span class="p-final ttStrike">51 995</span>';
    expect((await runSyncSource(sourceId)).priceChanges).toBe(1);
    expect(Number((await findVehicle()).price)).toBe(49995);
    expect((await findVehicle()).priceDroppedAt).not.toBeNull();
    priceHtml = '<span class="p-msg">Appelez pour un prix</span>';
    expect((await runSyncSource(sourceId)).priceChanges).toBe(0);
    expect(Number((await findVehicle()).price)).toBe(49995);
  });

  it("refreshes a truck from 6 to 17 to 22 photos and ignores a broken gallery", async () => {
    await prisma.syncSource.update({ where: { id: sourceId }, data: {
      adapter: "d2c", url: "https://mock.test/inventory.html",
    } });
    const url = "https://mock.test/neufs/Truck-id123.html";
    const filter = Buffer.from(JSON.stringify({ url: "/inventory-q0.html", basic: { fltPageId: [0, 36] } })).toString("base64");
    let count = 6;
    const gallery = () => Array.from({ length: count }, (_, i) =>
      `https://imagescdn.d2cmedia.ca/cbabc/1964/123/${i + 1}/Truck.jpg`);
    vi.stubGlobal("fetch", vi.fn(async (request: string) => {
      if (request === url) {
        const images = gallery().map(src => `<a rel="slider-lightbox[1]" href="${src}"></a>`).join("");
        return new Response(`<meta property="og:url" content="${url}">
          <script>{"vehicleIdentificationNumber":"${testVin}"}</script>
          <!-- OPEN PICTUREVIEWER --><img alt="photo 1 de ${count || 22}">${images}<!-- CLOSE PICTUREVIEWER -->`);
      }
      if (request.includes("filterid=")) return new Response("<ul></ul>");
      return new Response(`<input id="filterid" value="${filter}">
        <li class="carBoxWrapper" data-carid="123">
          <input name="vehicledata" data-vin="${testVin}" data-carid="123">
          <script type="application/ld+json">{"@type":"Vehicle","vehicleIdentificationNumber":"${testVin}","offers":{"url":"${url}"},"image":["https://mock.test/a.jpg","https://mock.test/b.jpg"]}</script>
        </li>`);
    }));
    let expected: string[] = [];
    for (count of [6, 17, 22, 0]) {
      if (count) expected = gallery();
      expect((await runSyncSource(sourceId)).errors).toBe(0);
      const photos = await prisma.vehiclePhoto.findMany({
        where: { vehicle: { vin: testVin, organizationId: orgId } },
        orderBy: { sortOrder: "asc" },
      });
      expect(photos.map(p => p.url)).toEqual(expected);
      expect(photos.filter(p => p.isPrimary)).toHaveLength(1);
    }
  });

  it("does not let an empty feed overwrite a vPIC field", async () => {
    await runSyncSource(sourceId);
    await prisma.vehicle.updateMany({
      where: { vin: testVin, organizationId: orgId },
      data: {
        engine: "5.3L V8",
        vinDecodedFields: ["engine"],
        vinDecodedAt: new Date(),
        vinDecodedVin: testVin,
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              engine: "",
              price: 25000,
            },
          ]),
      }),
    );

    await runSyncSource(sourceId);
    const vehicle = await prisma.vehicle.findFirst({
      where: { vin: testVin, organizationId: orgId },
    });
    expect(vehicle?.engine).toBe("5.3L V8");
    expect(vehicle?.vinDecodedFields).toContain("engine");
  });

  it("clears engine and trim when vinDecodedFields is empty and the site removes them", async () => {
    await runSyncSource(sourceId);
    await prisma.vehicle.updateMany({
      where: { vin: testVin, organizationId: orgId },
      data: {
        engine: "5.3L V8",
        trim: "AT4",
        vinDecodedFields: [],
        vinDecodedAt: new Date(),
        vinDecodedVin: testVin,
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              engine: "",
              trim: "",
              price: 25000,
            },
          ]),
      }),
    );

    await runSyncSource(sourceId);
    const vehicle = await prisma.vehicle.findFirstOrThrow({
      where: { vin: testVin, organizationId: orgId },
    });
    expect(vehicle.engine).toBeNull();
    expect(vehicle.trim).toBeNull();
    expect(vehicle.vinDecodedFields).toEqual([]);
    expect(isVinSourcedField(vehicle, "engine")).toBe(false);
    expect(isVinSourcedField(vehicle, "trim")).toBe(false);
  });

  it("lets a non-empty dealer value replace vPIC and drop the field marker", async () => {
    await runSyncSource(sourceId);
    await prisma.vehicle.updateMany({
      where: { vin: testVin, organizationId: orgId },
      data: {
        engine: "5.3L V8",
        vinDecodedFields: ["engine"],
        vinDecodedAt: new Date(),
        vinDecodedVin: testVin,
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              engine: "2.0L turbo",
              price: 25000,
            },
          ]),
      }),
    );

    await runSyncSource(sourceId);
    const vehicle = await prisma.vehicle.findFirst({
      where: { vin: testVin, organizationId: orgId },
    });
    expect(vehicle?.engine).toBe("2.0L turbo");
    expect(vehicle?.vinDecodedFields ?? []).not.toContain("engine");
  });

  it("keeps vPIC values after a real decode then a resync with empty specs", async () => {
    await runSyncSource(sourceId);
    const created = await prisma.vehicle.findFirstOrThrow({
      where: { vin: testVin, organizationId: orgId },
    });

    await processVinDecodeBatch({
      delayMs: 0,
      vehicleIds: [created.id],
      decodeVinFn: async () => ({
        vin: testVin,
        engine: "1.5L L4",
        drivetrain: "Intégrale",
        bodyStyle: "VUS",
      }),
      sleepFn: async () => undefined,
    });

    const decoded = await prisma.vehicle.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(decoded.engine).toBe("1.5L L4");
    expect(decoded.vinDecodedFields).toEqual(
      expect.arrayContaining(["engine", "drivetrain", "bodyStyle"]),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              engine: "",
              drivetrain: null,
              bodyStyle: "",
              price: 25000,
            },
          ]),
      }),
    );

    await runSyncSource(sourceId);
    const afterSync = await prisma.vehicle.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(afterSync.engine).toBe("1.5L L4");
    expect(afterSync.drivetrain).toBe("Intégrale");
    expect(afterSync.bodyStyle).toBe("VUS");
    expect(afterSync.make).toBe("Test");
  });

  it("detects price changes on re-sync", async () => {
    await runSyncSource(sourceId);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: testVin,
              year: 2024,
              make: "Test",
              model: "SyncCar",
              price: 23000,
            },
          ]),
      }),
    );

    const result = await runSyncSource(sourceId);
    expect(result.priceChanges).toBe(1);

    const notifications = await prisma.notification.findMany({
      where: { type: "PRICE_CHANGE" },
      orderBy: { createdAt: "desc" },
      take: 5,
    });
    const formatted = (23000).toLocaleString("fr-CA");
    expect(notifications.some((n) => n.message.includes(formatted))).toBe(true);
  });

  it("marks vehicles sold after two feed absences, ignoring failed processing", async () => {
    await runSyncSource(sourceId);
    const [vehicle, member] = await Promise.all([
      prisma.vehicle.findFirstOrThrow({
        where: { vin: testVin, organizationId: orgId },
      }),
      prisma.organizationMember.findFirstOrThrow({
        where: { organizationId: orgId },
      }),
    ]);
    const listing = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: vehicle.id,
        userId: member.userId,
        status: "ACTIVE",
        externalUrl:
          "https://www.facebook.com/marketplace/item/test-sync-listing",
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify([
            {
              vin: "TESTSYNC987654321",
              year: 2025,
              make: "Test",
              model: "Replacement",
              price: 30000,
            },
          ]),
      }),
    );

    const firstMissingResult = await runSyncSource(sourceId);
    expect(firstMissingResult.sold).toBe(0);

    const afterFirstMiss = await prisma.vehicle.findFirst({
      where: { vin: testVin, organizationId: orgId },
    });
    expect(afterFirstMiss?.status).toBe("AVAILABLE");
    expect(afterFirstMiss?.missingSyncCount).toBe(1);

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ vin: "TESTSYNC987654321", mileage: 3_000_000_000 }]),
      ),
    );
    const failed = await runSyncSource(sourceId);
    expect(failed.errors).toBe(1);
    expect(failed.sold).toBe(0);
    const unchanged = await prisma.vehicle.findUniqueOrThrow({
      where: { id: vehicle.id },
    });
    expect(unchanged.status).toBe("AVAILABLE");
    expect(unchanged.missingSyncCount).toBe(1);

    const result = await runSyncSource(sourceId);
    expect(result.sold).toBe(1);

    const removedVehicle = await prisma.vehicle.findFirst({
      where: { vin: testVin, organizationId: orgId },
    });
    expect(removedVehicle?.status).toBe("SOLD");
    expect(removedVehicle?.soldAt).not.toBeNull();
    const staleListing = await prisma.listing.findUnique({
      where: { id: listing.id },
    });
    expect(staleListing?.status).toBe("STALE");

    await prisma.vehicle.deleteMany({
      where: { vin: "TESTSYNC987654321", organizationId: orgId },
    });
  });

  it("routes a reported sale to the publisher once and preserves the sale date", async () => {
    await runSyncSource(sourceId);
    const vehicle = await prisma.vehicle.findFirstOrThrow({
      where: { vin: testVin, organizationId: orgId },
    });
    const member = await prisma.organizationMember.findFirstOrThrow({
      where: { organizationId: orgId },
    });
    const listing = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: vehicle.id,
        userId: member.userId,
        status: "ACTIVE",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify([{ vin: testVin, status: "sold" }])),
      ),
    );
    const simultaneous = await Promise.all([
      runSyncSource(sourceId),
      runSyncSource(sourceId),
    ]);
    expect(simultaneous.map((run) => run.errors)).toEqual([0, 0]);
    expect(simultaneous.map((run) => run.sold).sort()).toEqual([0, 1]);
    const first = await prisma.vehicle.findUniqueOrThrow({
      where: { id: vehicle.id },
    });
    expect(first.soldAt).not.toBeNull();
    expect((await runSyncSource(sourceId)).sold).toBe(0);
    const again = await prisma.vehicle.findUniqueOrThrow({
      where: { id: vehicle.id },
    });
    expect(again.soldAt).toEqual(first.soldAt);
    expect(
      (await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } }))
        .status,
    ).toBe("STALE");
    expect(
      await prisma.notification.count({
        where: {
          type: "SOLD_ALERT",
          userId: member.userId,
          metadata: { path: ["vehicleId"], equals: vehicle.id },
        },
      }),
    ).toBe(1);
  });

  it("marks source as error on fetch failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        headers: { get: () => null },
        text: async () => "",
      }),
    );

    await expect(runSyncSource(sourceId)).rejects.toThrow("HTTP 500");

    const source = await prisma.syncSource.findUnique({
      where: { id: sourceId },
    });
    expect(source?.lastSyncStatus).toBe("error");
  });
});
