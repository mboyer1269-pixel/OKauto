import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@okauto/database";
import { signAccessToken } from "@/lib/auth";
import { POST as createVehicle } from "@/app/api/v1/vehicles/route";
import { GET as getVehicles } from "@/app/api/v1/vehicles/route";
import { GET as getListings } from "@/app/api/v1/listings/route";
import { POST as confirmRenewal } from "@/app/api/v1/listings/[id]/confirm-renewal/route";
import { PATCH as patchVehicle } from "@/app/api/v1/vehicles/[id]/route";
import { POST as bulkVehicles } from "@/app/api/v1/vehicles/bulk/route";
import { getPublishQueue, getTodayQueue } from "@/lib/sales-ops";
import { confirmFeedAbsenceVehicles } from "@/lib/services";
import { withListingCreateLock } from "@/lib/listing-guards";
import { updateVehicleInTransaction } from "@/lib/vehicle-mutations";

describe("reliability audit: inventory transitions and publication queues", () => {
  let orgId: string;
  let ownerId: string;
  let colleagueId: string;
  let outsiderId: string;
  let token: string;
  const users: string[] = [];

  beforeAll(async () => {
    for (const name of ["Owner", "Colleague", "Outsider"]) {
      const user = await prisma.user.create({
        data: {
          name,
          email: `audit-${randomUUID()}@example.com`,
          passwordHash: "unused",
        },
      });
      users.push(user.id);
    }
    [ownerId, colleagueId, outsiderId] = users;
    const org = await prisma.organization.create({
      data: {
        name: "Audit Motors",
        slug: `audit-${randomUUID()}`,
        marketplaceMonthlyVehicleLimit: 30,
        members: {
          create: [
            {
              userId: ownerId,
              role: "OWNER",
              marketplaceMonthlyVehicleLimit: 2,
            },
            { userId: colleagueId, role: "SALESPERSON" },
          ],
        },
      },
    });
    orgId = org.id;
    token = await signAccessToken({
      sub: ownerId,
      orgId,
      role: "OWNER",
      email: "audit@example.com",
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.organization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  const request = (body: unknown, method = "POST") =>
    new Request("http://localhost/api/v1/vehicles", {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const context = (id = "") => ({ params: Promise.resolve({ id }) });
  const vehicle = (extra = {}) =>
    prisma.vehicle.create({
      data: {
        organizationId: orgId,
        make: "Test",
        model: "Auto",
        price: 25000,
        mileage: 10000,
        assignedToId: ownerId,
        ...extra,
      },
    });
  const patch = (id: string, data: unknown) =>
    patchVehicle(request(data, "PATCH"), context(id));
  const bulk = (id: string, data: object) =>
    bulkVehicles(request({ vehicleIds: [id], ...data }), context());
  const alerts = (id: string) =>
    prisma.notification.count({
      where: {
        type: "SOLD_ALERT",
        metadata: { path: ["vehicleId"], equals: id },
      },
    });

  it("rejects assignment outside the dealership on create, patch and bulk", async () => {
    const v = await vehicle();
    const responses = [
      await createVehicle(request({ assignedToId: outsiderId }), context()),
      await patch(v.id, { assignedToId: outsiderId }),
      await bulk(v.id, { assignedToId: outsiderId }),
    ];
    expect(responses.map((r) => r.status)).toEqual([400, 400, 400]);
    expect(
      (await prisma.vehicle.findUniqueOrThrow({ where: { id: v.id } }))
        .assignedToId,
    ).toBe(ownerId);
  });

  it("dates a vehicle created as sold", async () => {
    const res = await createVehicle(request({ status: "SOLD" }), context());
    expect(res.status).toBe(201);
    expect((await res.json()).soldAt).toBeTruthy();
  });

  it("keeps the Carfax preference supplied when creating a vehicle", async () => {
    const res = await createVehicle(
      request({ includeCarfaxSourceUrl: false }),
      context(),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).includeCarfaxSourceUrl).toBe(false);
  });

  it("allows an active colleague and clearing an assignment", async () => {
    const v = await vehicle();
    expect((await patch(v.id, { assignedToId: colleagueId })).status).toBe(200);
    expect(
      (await prisma.vehicle.findUniqueOrThrow({ where: { id: v.id } }))
        .assignedToId,
    ).toBe(colleagueId);
    expect((await bulk(v.id, { assignedToId: null })).status).toBe(200);
    expect(
      (await prisma.vehicle.findUniqueOrThrow({ where: { id: v.id } }))
        .assignedToId,
    ).toBeNull();
  });

  it("rejects assigning an inactive member", async () => {
    const v = await vehicle();
    await prisma.user.update({
      where: { id: colleagueId },
      data: { isActive: false },
    });
    try {
      expect((await patch(v.id, { assignedToId: colleagueId })).status).toBe(
        400,
      );
    } finally {
      await prisma.user.update({
        where: { id: colleagueId },
        data: { isActive: true },
      });
    }
  });

  it("preserves sale date and sends one alert on repeated bulk sale", async () => {
    const originalDate = new Date("2026-01-01T12:00:00Z");
    const v = await vehicle({ status: "SOLD", soldAt: originalDate });
    expect((await bulk(v.id, { status: "SOLD" })).status).toBe(200);
    expect(
      (await prisma.vehicle.findUniqueOrThrow({ where: { id: v.id } })).soldAt,
    ).toEqual(originalDate);
    expect(await alerts(v.id)).toBe(0);
  });

  it.each(["patch", "bulk"])(
    "clears a cancelled sale date via %s",
    async (method) => {
      const v = await vehicle({ status: "SOLD", soldAt: new Date() });
      const res =
        method === "patch"
          ? await patch(v.id, { status: "AVAILABLE" })
          : await bulk(v.id, { status: "AVAILABLE" });
      expect(res.status).toBe(200);
      expect(
        (await prisma.vehicle.findUniqueOrThrow({ where: { id: v.id } }))
          .soldAt,
      ).toBeNull();
    },
  );

  it("commits concurrent sales with one seller alert and one stable date", async () => {
    const v = await vehicle();
    const listing = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: v.id,
        userId: ownerId,
        status: "ACTIVE",
      },
    });
    const responses = await Promise.all([
      patch(v.id, { status: "SOLD" }),
      bulk(v.id, { status: "SOLD" }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(await alerts(v.id)).toBe(1);
    expect(
      (await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } }))
        .status,
    ).toBe("STALE");
  });

  it("confirms an absent vehicle only once across simultaneous requests", async () => {
    const v = await vehicle({ feedAbsenceStatus: "PENDING_REVIEW" });
    const results = await Promise.all([
      confirmFeedAbsenceVehicles(orgId, [v.id], "sold"),
      confirmFeedAbsenceVehicles(orgId, [v.id], "sold"),
    ]);
    expect(results.reduce((sum, result) => sum + result.updated, 0)).toBe(1);
    expect(await alerts(v.id)).toBe(1);
  });

  it("rolls back the sale and listing when notification storage fails", async () => {
    const v = await vehicle();
    const listing = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: v.id,
        userId: ownerId,
        status: "ACTIVE",
      },
    });
    await expect(
      prisma.$transaction(async (tx) => {
        const failingTx = Object.create(tx);
        failingTx.notification = {
          create: async () => {
            throw new Error("notification unavailable");
          },
        };
        await updateVehicleInTransaction(failingTx, orgId, v.id, {
          status: "SOLD",
        });
      }),
    ).rejects.toThrow("notification unavailable");
    const stored = await prisma.vehicle.findUniqueOrThrow({
      where: { id: v.id },
    });
    expect(stored.status).toBe("AVAILABLE");
    expect(stored.soldAt).toBeNull();
    expect(
      (await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } }))
        .status,
    ).toBe("ACTIVE");
    expect(await alerts(v.id)).toBe(0);
  });

  it("rechecks availability under the publication lock after a concurrent sale", async () => {
    const v = await vehicle();
    // Simulate a route that read AVAILABLE before the sale committed.
    expect(v.status).toBe("AVAILABLE");
    expect((await patch(v.id, { status: "SOLD" })).status).toBe(200);
    await expect(
      withListingCreateLock(
        {
          organizationId: orgId,
          userId: ownerId,
          vehicleId: v.id,
          platform: "facebook_marketplace",
        },
        async (tx) =>
          tx.listing.create({
            data: {
              organizationId: orgId,
              userId: ownerId,
              vehicleId: v.id,
              status: "ACTIVE",
            },
          }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "VEHICLE_NOT_AVAILABLE" });
    expect(await prisma.listing.count({ where: { vehicleId: v.id } })).toBe(0);
  });

  it("uses the member quota consistently and does not suggest active team listings", async () => {
    const own = await vehicle();
    const team = await vehicle();
    const free = await vehicle();
    await prisma.listing.createMany({
      data: [
        {
          organizationId: orgId,
          vehicleId: own.id,
          userId: ownerId,
          status: "ACTIVE",
        },
        {
          organizationId: orgId,
          vehicleId: team.id,
          userId: colleagueId,
          status: "ACTIVE",
        },
      ],
    });
    const queue = await getPublishQueue(orgId, ownerId);
    const today = await getTodayQueue(orgId, ownerId);
    expect(queue.monthlyLimit).toBe(today.quota.limit);
    expect(queue.remainingThisMonth).toBe(today.quota.remaining);
    const todayIds = today.suggestions.map((item) => item.vehicle.id);
    expect(todayIds).not.toContain(own.id);
    expect(todayIds).not.toContain(team.id);
    expect(todayIds).toContain(free.id);
  });

  it("filters price corrections before pagination and returns the filtered total", async () => {
    const old = await vehicle();
    const recent = await vehicle();
    const correction = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: old.id,
        userId: ownerId,
        priceAtListing: 20000,
        listedAt: new Date("2026-01-01T12:00:00Z"),
      },
    });
    await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: recent.id,
        userId: ownerId,
        priceAtListing: 25000,
      },
    });
    const response = await getListings(
      new Request("http://localhost/api/v1/listings?health=price&limit=1", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      context(),
    );
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.listings.map((item: { id: string }) => item.id)).toEqual([
      correction.id,
    ]);
    expect(data.pagination).toMatchObject({ total: 1, totalPages: 1 });
  });

  it("applies the configured renewal delay in inventory, publications and confirmation", async () => {
    const v = await vehicle();
    const listing = await prisma.listing.create({
      data: {
        organizationId: orgId,
        vehicleId: v.id,
        userId: ownerId,
        listedAt: new Date(Date.now() - 10 * 86400000),
      },
    });
    await prisma.organization.update({
      where: { id: orgId },
      data: { listingRenewalDays: 30 },
    });
    const headers = { Authorization: `Bearer ${token}` };
    const response = await getListings(
      new Request("http://localhost/api/v1/listings?limit=100", { headers }),
      context(),
    );
    const data = await response.json();
    expect(
      data.listings.find((item: { id: string }) => item.id === listing.id)
        .health.renewDue,
    ).toBe(false);
    const inventoryResponse = await getVehicles(
      new Request("http://localhost/api/v1/vehicles?limit=100", { headers }),
      context(),
    );
    const inventory = await inventoryResponse.json();
    expect(
      inventory.vehicles.find((item: { id: string }) => item.id === v.id)
        .listings[0].health.renewDue,
    ).toBe(false);
    expect(
      (await confirmRenewal(request({}), context(listing.id))).status,
    ).toBe(409);
    await prisma.organization.update({
      where: { id: orgId },
      data: { listingRenewalDays: 3 },
    });
    const renewed = await confirmRenewal(request({}), context(listing.id));
    expect(renewed.status).toBe(200);
    expect((await renewed.json()).message).toContain("3 jours");
  });
});
