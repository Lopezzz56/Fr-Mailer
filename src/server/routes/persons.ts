// Person identity endpoints (PR #7A read layer + PR #7B safe management).
// All mutations require contacts.manage and execute transactionally with audit logs.
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import prisma from "../db.js";
import { asyncHandler, AppError } from "../middleware/error-handler.js";
import { requirePermission } from "../middleware/session.js";
import { ok, okPage, searchParam, skipTake } from "../lib/http.js";
import {
  personDetailInclude,
  personSummaryInclude,
  toPersonDetailDto,
  toPersonSummaryDto,
} from "../lib/serialize.js";
import {
  addPersonEmail,
  createPerson,
  linkContactToPerson,
  setPrimaryPersonEmail,
  unlinkContactFromPerson,
  updatePerson,
  updatePersonEmail,
} from "../services/person-service.js";
import {
  AddPersonEmailSchema,
  CreatePersonSchema,
  IdSchema,
  LinkContactToPersonSchema,
  PaginationQuerySchema,
  UnlinkContactFromPersonSchema,
  UpdatePersonEmailSchema,
  UpdatePersonSchema,
} from "../../shared/types.js";

const router = Router();
const canManageContacts = requirePermission("contacts.manage");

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

router.post(
  "/",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const input = CreatePersonSchema.parse(req.body);
    const person = await createPerson(req, input, req.user?.id);
    ok(res, person, 201);
  })
);

router.patch(
  "/:id",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const input = UpdatePersonSchema.parse(req.body);
    const person = await updatePerson(req, id, input);
    ok(res, person);
  })
);

router.post(
  "/:id/contacts/link",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const { contactId } = LinkContactToPersonSchema.parse(req.body);
    const person = await linkContactToPerson(req, id, contactId);
    ok(res, person);
  })
);

router.post(
  "/:id/contacts/unlink",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const { contactId } = UnlinkContactFromPersonSchema.parse(req.body);
    const person = await unlinkContactFromPerson(req, id, contactId);
    ok(res, person);
  })
);

router.post(
  "/:id/emails",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const input = AddPersonEmailSchema.parse(req.body);
    const person = await addPersonEmail(req, id, input);
    ok(res, person, 201);
  })
);

router.patch(
  "/:id/emails/:emailId",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const emailId = IdSchema.parse(req.params.emailId);
    const input = UpdatePersonEmailSchema.parse(req.body);
    const person = await updatePersonEmail(req, id, emailId, input);
    ok(res, person);
  })
);

router.post(
  "/:id/emails/:emailId/primary",
  canManageContacts,
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const emailId = IdSchema.parse(req.params.emailId);
    const person = await setPrimaryPersonEmail(req, id, emailId);
    ok(res, person);
  })
);

export default router;
