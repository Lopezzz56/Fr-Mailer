// Read-only Person identity endpoints (PR #7A).
// Exposes existing Person and PersonEmailAddress records without mutating data or merging contacts.
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import prisma from "../db.js";
import { asyncHandler, AppError } from "../middleware/error-handler.js";
import { ok, okPage, searchParam, skipTake } from "../lib/http.js";
import {
  personDetailInclude,
  personSummaryInclude,
  toPersonDetailDto,
  toPersonSummaryDto,
} from "../lib/serialize.js";
import { IdSchema, PaginationQuerySchema } from "../../shared/types.js";

const router = Router();

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { page, pageSize } = PaginationQuerySchema.parse(req.query);
    const search = searchParam(req.query.search);

    const where: Prisma.PersonWhereInput = {};
    if (search) {
      where.OR = [
        { displayName: { contains: search, mode: "insensitive" } },
        { firstName: { contains: search, mode: "insensitive" } },
        { lastName: { contains: search, mode: "insensitive" } },
        { company: { contains: search, mode: "insensitive" } },
        { emailAddresses: { some: { email: { contains: search, mode: "insensitive" } } } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.person.findMany({
        where,
        include: personSummaryInclude,
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        ...skipTake(page, pageSize),
      }),
      prisma.person.count({ where }),
    ]);

    okPage(res, rows.map(toPersonSummaryDto), page, pageSize, total);
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const person = await prisma.person.findUnique({
      where: { id },
      include: personDetailInclude,
    });
    if (!person) {
      throw AppError.notFound("PERSON_NOT_FOUND", "That person no longer exists.");
    }
    ok(res, toPersonDetailDto(person));
  })
);

export default router;
