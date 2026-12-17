import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import prisma from "../db.js";

vi.mock("../services/analytics-service.js", () => ({
  getCampaignAnalytics: vi.fn().mockResolvedValue({ campaignId: "camp-private" }),
  getWorkspaceTemplateAnalytics: vi.fn().mockResolvedValue({}),
}));

import analyticsRouter from "./analytics.js";

describe("Campaign analytics route authorization", () => {
  it("blocks an employee who is neither owner nor collaborator", async () => {
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({
      id: "camp-private",
      createdById: "owner",
      collaborators: [],
    } as any);

    const app = express();
    app.use((req: any, _res, next) => {
      req.user = {
        id: "outsider",
        email: "outsider@focusrealm.test",
        name: "Outsider",
        role: "EMPLOYEE",
        status: "ACTIVE",
        canSendWithoutApproval: false,
      };
      next();
    });
    app.use("/api/analytics", analyticsRouter);

    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/analytics/campaigns/camp-private`);
      expect(response.status).toBe(403);
    } finally {
      server.close();
    }
  });
});
