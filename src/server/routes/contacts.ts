// Contacts, import, and contact detail
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import prisma from "../db.js";
import { asyncHandler, AppError } from "../middleware/error-handler.js";
import { requirePermission } from "../middleware/session.js";
import { audit } from "../lib/audit.js";
import { ok, okPage, searchParam, skipTake } from "../lib/http.js";
import { contactInclude, contactListInclude, toContactDtos, toSendDto } from "../lib/serialize.js";
import { parseWorkbook, planImport, runImport, selectSheet, suggestMapping, validateMapping } from "../services/contact-import.js";
import {
  VERIFICATION_STALE_MS,
  enqueueContactVerification,
  getContactVerificationSummary,
  verifyContactsAndCache,
} from "../services/email-verification.js";
import { computeImportQuality, detectProspectListType } from "../services/classification.js";
import { invalidateOverviewCache } from "./overview.js";
import { rescreenCampaignsForList } from "../services/recipient-screening.js";
import { visibleListsWhere } from "../lib/resource-visibility.js";
import {
  ALL_SHEETS,
  ContactBatchInputSchema,
  ContactInputSchema,
  IdSchema,
  ImportConfigSchema,
  ImportOptionsSchema,
  MAX_IMPORT_BYTES,
  PaginationQuerySchema,
  type ImportPreviewDto,
} from "../../shared/types.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } });

function requireFile(file: Express.Multer.File | undefined): Express.Multer.File {
  if (!file) throw AppError.badRequest("NO_FILE", "Choose a .csv or .xlsx file to upload.");
  return file;
}

// ---------------------------------------------------------------------------
// List & search
const cachedDefaultContacts = new Map<string, { data: any[]; total: number; expiresAt: number }>();
let cachedContactFields: { data: { name: string; count: number }[]; expiresAt: number } | null = null;
const CONTACTS_CACHE_TTL_MS = 20_000;

export function invalidateContactsCache(): void {
  cachedDefaultContacts.clear();
  cachedContactFields = null;
}

// ---------------------------------------------------------------------------

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { page, pageSize } = PaginationQuerySchema.parse(req.query);
    const search = searchParam(req.query.search);
    const listId = searchParam(req.query.listId);
    const filter = searchParam(req.query.filter); // "suppressed" | "no_list"

    const isDefaultQuery = !search && !listId && !filter && page === 1 && pageSize === 25;
    const now = Date.now();
    const userId = req.user!.id;
    const cached = cachedDefaultContacts.get(userId);
    if (isDefaultQuery && cached && cached.expiresAt > now) {
      return okPage(res, cached.data, page, pageSize, cached.total);
    }

    const where: Prisma.ContactWhereInput = {};
    if (search) {
      where.OR = ["email", "firstName", "lastName", "company"].map((f) => ({ [f]: { contains: search, mode: "insensitive" } }));
    }
    if (listId) where.memberships = { some: { contactListId: listId } };
    if (filter === "no_list") where.memberships = { none: {} };
    if (filter === "suppressed") {
      const suppressed = await prisma.suppressionEntry.findMany({ select: { email: true } });
      where.email = { in: suppressed.map((s) => s.email) };
    }
    if (filter === "valid" || filter === "invalid" || filter === "risky" || filter === "unknown") {
      where.emailVerificationStatus = filter.toUpperCase() as "VALID" | "INVALID" | "RISKY" | "UNKNOWN";
    }
    if (filter === "unverified") {
      where.emailVerificationStatus = null;
    }

    const [rows, total] = await Promise.all([
      prisma.contact.findMany({ where, include: contactListInclude, orderBy: { importedAt: "desc" }, ...skipTake(page, pageSize) }),
      prisma.contact.count({ where }),
    ]);
    const dtos = await toContactDtos(rows, userId);
    if (isDefaultQuery) {
      cachedDefaultContacts.set(userId, { data: dtos, total, expiresAt: now + CONTACTS_CACHE_TTL_MS });
    }
    okPage(res, dtos, page, pageSize, total);
  })
);

router.get(
  "/verification-summary",
  asyncHandler(async (req, res) => {
    const listId = searchParam(req.query.listId);
    const summary = await getContactVerificationSummary(listId);
    ok(res, summary);
  })
);

/** Custom field names in use — offered as merge fields in the template editor */
router.get(
  "/fields",
  asyncHandler(async (_req, res) => {
    const now = Date.now();
    if (cachedContactFields && cachedContactFields.expiresAt > now) {
      return ok(res, cachedContactFields.data);
    }
    const rows = await prisma.$queryRaw<{ key: string; count: bigint }[]>`
      SELECT key, COUNT(*) AS count FROM contacts, jsonb_object_keys("customFields") AS key
      GROUP BY key ORDER BY count DESC, key LIMIT 100`;
    const data = rows.map((r) => ({ name: r.key, count: Number(r.count) }));
    cachedContactFields = { data, expiresAt: now + 60_000 };
    ok(res, data);
  })
);

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function readConfig(body: { config?: unknown }): unknown {
  try {
    return JSON.parse(String(body.config ?? "{}"));
  } catch {
    throw AppError.badRequest("BAD_CONFIG", "The import settings couldn't be read. Refresh and try again.");
  }
}

/** Parse the file and show one sheet (form field "sheet"), the workbook's sheets, and a suggested mapping */
router.post(
  "/import/preview",
  requirePermission("contacts.manage"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const file = requireFile(req.file);
    const sheets = await parseWorkbook(file.buffer, file.originalname);
    const requested = typeof req.body.sheet === "string" && req.body.sheet ? req.body.sheet : sheets[0]!.name;
    const table = selectSheet(sheets, requested);
    const suggestedListType = detectProspectListType(table.headers, table.rows.slice(0, 10));
    const suggestedMapping = suggestMapping(table.headers, suggestedListType);
    const qualityBreakdown = computeImportQuality(table.headers, suggestedMapping, suggestedListType);

    const data: ImportPreviewDto = {
      fileName: file.originalname,
      sheets: sheets.map((s) => ({ name: s.name, rowCount: s.rows.length, headers: s.headers })),
      sheet: requested,
      headers: table.headers,
      sampleRows: table.rows.slice(0, 5),
      totalRows: table.rows.length,
      suggestedMapping,
      suggestedListType,
      readinessScore: qualityBreakdown.score,
      qualityBreakdown,
    };
    ok(res, data);
  })
);

/** Check the email column with the chosen mapping: what's cleaned, split, duplicated, or needs fixing */
router.post(
  "/import/analyze",
  requirePermission("contacts.manage"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const file = requireFile(req.file);
    const options = ImportOptionsSchema.parse(readConfig(req.body));
    const table = selectSheet(await parseWorkbook(file.buffer, file.originalname), options.sheet);
    const mapping = validateMapping(options.mapping, table.headers);
    ok(res, planImport(table, mapping, options.multiEmail, options.fixes).analysis);
  })
);

router.post(
  "/import",
  requirePermission("contacts.manage"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const file = requireFile(req.file);
    const config = ImportConfigSchema.parse(readConfig(req.body));
    if (!config.listId && !config.newListName) throw AppError.badRequest("NO_LIST", "Choose a list to import into, or name a new one.");

    const table = selectSheet(await parseWorkbook(file.buffer, file.originalname), config.sheet);
    const mapping = validateMapping(config.mapping, table.headers);
    const result = await runImport({
      sheet: table,
      fileName: config.sheet && config.sheet !== ALL_SHEETS && config.sheet !== "CSV" ? `${file.originalname} › ${config.sheet}` : file.originalname,
      mapping,
      policy: config.duplicatePolicy,
      multiEmail: config.multiEmail,
      fixes: config.fixes,
      listId: config.listId,
      newListName: config.newListName,
      userId: req.user!.id,
    });
    if (result.list?.id) {
      await rescreenCampaignsForList(result.list.id);
    }
    await audit(req, {
      action: "contacts.import",
      entityType: "ImportBatch",
      entityId: result.id,
      metadata: { file: result.fileName, list: result.list?.name, created: result.created, updated: result.updated, skipped: result.skipped },
    });
    ok(res, result, 201);
  })
);

router.get(
  "/imports",
  asyncHandler(async (_req, res) => {
    const batches = await prisma.importBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 20,
      include: { contactList: { select: { id: true, name: true } }, createdBy: { select: { id: true, name: true } } },
    });
    ok(
      res,
      batches.map((b) => ({
        id: b.id,
        fileName: b.fileName,
        list: b.contactList,
        createdBy: b.createdBy,
        totalRows: b.totalRows,
        created: b.created,
        updated: b.updated,
        unchanged: b.unchanged,
        skipped: b.skipped,
        duplicatePolicy: b.duplicatePolicy,
        createdAt: b.createdAt.toISOString(),
      }))
    );
  })
);

// ---------------------------------------------------------------------------
// Single contact
// ---------------------------------------------------------------------------

router.post(
  "/bulk",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const input = ContactBatchInputSchema.parse(req.body);
    const { emails, listIds, ...contactData } = input;
    const contactIds = await prisma.$transaction(async (tx) => {
      if (listIds.length) {
        const found = await tx.contactList.findMany({
          where: { id: { in: listIds }, AND: [visibleListsWhere(req.user!.id)] },
          select: { id: true },
        });
        if (found.length !== listIds.length) throw AppError.notFound("LIST_NOT_FOUND", "One or more selected lists no longer exist.");
        // Canonical lock order: acquire FOR UPDATE on parent contact_lists rows before nested membership writes
        for (const contactListId of [...listIds].sort()) {
          await tx.$queryRaw`SELECT "id" FROM "contact_lists" WHERE "id" = ${contactListId} FOR UPDATE`;
        }
      }

      const ids: string[] = [];
      for (const email of emails) {
        const existing = await tx.contact.findUnique({ where: { email }, select: { id: true } });
        const contact = existing
          ? await tx.contact.update({
              where: { id: existing.id },
              data: { memberships: { connectOrCreate: listIds.map((contactListId) => ({
                where: { contactId_contactListId: { contactId: existing.id, contactListId } },
                create: { contactListId },
              })) } },
              select: { id: true },
            })
          : await tx.contact.create({
              data: {
                ...contactData,
                email,
                source: "manual",
                memberships: { create: listIds.map((contactListId) => ({ contactListId })) },
              },
              select: { id: true },
            });
        ids.push(contact.id);
      }
      await audit(req, {
        action: "contact.create",
        entityType: "Contact",
        metadata: { count: ids.length, emailCount: emails.length, multipleAddresses: emails.length > 1 },
      }, tx);
      return ids;
    });

    const contacts = await prisma.contact.findMany({
      where: { id: { in: contactIds } },
      include: contactInclude,
    });
    enqueueContactVerification(contacts);
    invalidateContactsCache();
    const byId = new Map((await toContactDtos(contacts, req.user!.id)).map((contact) => [contact.id, contact]));
    ok(res, contactIds.map((id) => byId.get(id)).filter(Boolean), 201);
  })
);

router.post(
  "/",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const input = ContactInputSchema.parse(req.body);
    const { listIds } = z.object({ listIds: z.array(IdSchema).max(50).default([]) }).parse(req.body);
    if (listIds.length) {
      const lists = await prisma.contactList.findMany({
        where: { id: { in: listIds }, AND: [visibleListsWhere(req.user!.id)] },
        select: { id: true },
      });
      if (lists.length !== listIds.length) throw AppError.notFound("LIST_NOT_FOUND", "One or more selected lists no longer exist.");
    }

    const existing = await prisma.contact.findUnique({
      where: { email: input.email },
      include: contactInclude,
    });

    if (existing) {
      // If contact already exists, link to the target list(s) without failing with duplicate error
      if (listIds.length > 0) {
        const sortedListIds = [...listIds].sort();
        await prisma.$transaction(async (tx) => {
          for (const contactListId of sortedListIds) {
            await tx.$queryRaw`SELECT "id" FROM "contact_lists" WHERE "id" = ${contactListId} FOR UPDATE`;
            await tx.listMembership.upsert({
              where: { contactId_contactListId: { contactId: existing.id, contactListId } },
              create: { contactId: existing.id, contactListId },
              update: {},
            });
          }
        });
        await Promise.all(listIds.map((contactListId) => rescreenCampaignsForList(contactListId)));
      }
      const updated = await prisma.contact.findUnique({ where: { id: existing.id }, include: contactInclude });
      ok(res, (await toContactDtos([updated!], req.user!.id))[0], 200);
      return;
    }

    const contact = await prisma.$transaction(async (tx) => {
      if (listIds.length > 0) {
        for (const contactListId of [...listIds].sort()) {
          await tx.$queryRaw`SELECT "id" FROM "contact_lists" WHERE "id" = ${contactListId} FOR UPDATE`;
        }
      }
      return tx.contact.create({
        data: {
          ...input,
          source: "manual",
          memberships: { create: listIds.map((contactListId) => ({ contactListId })) },
        },
        include: contactInclude,
      });
    });
    enqueueContactVerification([contact]);
    if (listIds.length > 0) {
      await Promise.all(listIds.map((contactListId) => rescreenCampaignsForList(contactListId)));
    }
    invalidateContactsCache();
    await audit(req, { action: "contact.create", entityType: "Contact", entityId: contact.id, metadata: { email: contact.email } });
    ok(res, (await toContactDtos([contact], req.user!.id))[0], 201);
  })
);

router.post(
  "/verify",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        ids: z.array(IdSchema).max(500).optional(),
        force: z.boolean().optional().default(false),
      })
      .parse(req.body ?? {});

    const staleBefore = new Date(Date.now() - VERIFICATION_STALE_MS);
    const contacts = body.ids?.length
      ? await prisma.contact.findMany({
          where: { id: { in: body.ids } },
          select: { id: true, email: true, emailVerifiedAt: true, emailVerificationStatus: true },
        })
      : await prisma.contact.findMany({
          where: body.force
            ? {}
            : {
                OR: [
                  { emailVerificationStatus: null },
                  { emailVerifiedAt: null },
                  { emailVerifiedAt: { lt: staleBefore } },
                ],
              },
          select: { id: true, email: true, emailVerifiedAt: true, emailVerificationStatus: true },
          take: 500,
          orderBy: { importedAt: "desc" },
        });

    const verifiedMap = await verifyContactsAndCache(contacts, { force: body.force });
    invalidateContactsCache();

    const counts = { VALID: 0, INVALID: 0, RISKY: 0, UNKNOWN: 0 };
    for (const r of verifiedMap.values()) {
      counts[r.status]++;
    }

    await audit(req, {
      action: "contacts.verify",
      entityType: "Contact",
      metadata: { requested: contacts.length, verified: verifiedMap.size, counts },
    });

    ok(res, { verified: verifiedMap.size, counts });
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const contact = await prisma.contact.findUnique({ where: { id }, include: contactInclude });
    if (!contact) throw AppError.notFound("CONTACT_NOT_FOUND", "That contact no longer exists.");
    const sends = await prisma.send.findMany({
      where: { contactId: id, status: { not: "SKIPPED" } },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: { campaign: { select: { id: true, name: true } } },
    });
    ok(res, {
      ...(await toContactDtos([contact], req.user!.id))[0],
      history: sends.map((s) => ({ ...toSendDto(s), campaign: s.campaign })),
    });
  })
);

router.patch(
  "/:id",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const input = ContactInputSchema.partial().parse(req.body);
    const existingContact = await prisma.contact.findUnique({ where: { id }, select: { email: true } });
    if (!existingContact) throw AppError.notFound("CONTACT_NOT_FOUND", "That contact no longer exists.");
    const emailChanged = Boolean(input.email && input.email.trim().toLowerCase() !== existingContact.email.toLowerCase());
    const data: Prisma.ContactUpdateInput = {
      ...input,
      ...(emailChanged
        ? {
            emailVerificationStatus: null,
            emailVerificationReason: null,
            emailVerifiedAt: null,
          }
        : {}),
    };
    // If a person manually updates segment or persona and doesn't specify status, mark as MANUAL
    if (input.hotelSegment !== undefined && input.hotelSegmentStatus === undefined) {
      data.hotelSegmentStatus = input.hotelSegment ? "MANUAL" : null;
      data.hotelSegmentConfidence = input.hotelSegment ? 1.0 : null;
    }
    if (input.contactPersona !== undefined && input.contactPersonaStatus === undefined) {
      data.contactPersonaStatus = input.contactPersona ? "MANUAL" : null;
      data.contactPersonaConfidence = input.contactPersona ? 1.0 : null;
    }
    const contact = await prisma.contact.update({ where: { id }, data, include: contactInclude });
    if (emailChanged) {
      enqueueContactVerification([contact], { force: true });
    }
    invalidateContactsCache();
    await audit(req, { action: "contact.update", entityType: "Contact", entityId: id, metadata: { email: contact.email, fields: Object.keys(input) } });
    ok(res, (await toContactDtos([contact], req.user!.id))[0]);
  })
);

router.patch(
  "/:id/classification",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const schema = z.object({
      hotelSegment: z.string().trim().max(100).optional().nullable(),
      hotelSegmentConfidence: z.coerce.number().min(0).max(1).optional().nullable(),
      hotelSegmentStatus: z.enum(["GUESSED", "VERIFIED", "MANUAL", "REJECTED"]).optional().nullable(),
      contactPersona: z.string().trim().max(100).optional().nullable(),
      contactPersonaConfidence: z.coerce.number().min(0).max(1).optional().nullable(),
      contactPersonaStatus: z.enum(["GUESSED", "VERIFIED", "MANUAL", "REJECTED"]).optional().nullable(),
    });
    const input = schema.parse(req.body);
    const data: Prisma.ContactUpdateInput = { ...input };
    if (input.hotelSegment !== undefined && input.hotelSegmentStatus === undefined) {
      data.hotelSegmentStatus = input.hotelSegment ? "MANUAL" : null;
      data.hotelSegmentConfidence = input.hotelSegment ? 1.0 : null;
    }
    if (input.contactPersona !== undefined && input.contactPersonaStatus === undefined) {
      data.contactPersonaStatus = input.contactPersona ? "MANUAL" : null;
      data.contactPersonaConfidence = input.contactPersona ? 1.0 : null;
    }
    const contact = await prisma.contact.update({ where: { id }, data, include: contactInclude });
    await audit(req, {
      action: "contact.classify",
      entityType: "Contact",
      entityId: id,
      metadata: { hotelSegment: contact.hotelSegment, contactPersona: contact.contactPersona },
    });
    ok(res, (await toContactDtos([contact], req.user!.id))[0]);
  })
);

router.post(
  "/delete",
  requirePermission("contacts.manage"),
  asyncHandler(async (req, res) => {
    const { ids } = z.object({ ids: z.array(IdSchema).min(1).max(1000) }).parse(req.body);
    const memberships = await prisma.listMembership.findMany({
      where: { contactId: { in: ids } },
      select: { contactListId: true },
      distinct: ["contactListId"],
    });
    const affectedListIds = memberships.map((m) => m.contactListId);
    const { count } = await prisma.contact.deleteMany({ where: { id: { in: ids } } });
    if (affectedListIds.length > 0) {
      await Promise.all(affectedListIds.map((listId) => rescreenCampaignsForList(listId)));
    }
    await audit(req, { action: "contacts.delete", entityType: "Contact", metadata: { count } });
    ok(res, { deleted: count });
  })
);

export default router;
