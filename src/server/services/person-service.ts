// Safe, explicit Person & PersonEmailAddress management (PR #7B).
//
// Design guarantees:
// - Every mutation and its AuditLog entry execute inside the same Prisma transaction.
// - Primary-email mutations lock the Person row (FOR UPDATE) to serialize concurrent switches.
// - Email addresses are never silently transferred between Persons (409 EMAIL_ALREADY_ASSIGNED).
// - Linking a Contact uses a conditional updateMany(where: { personId: null }) so concurrent
//   requests cannot overwrite an existing link (409 CONTACT_ALREADY_LINKED).
// - Existing Contact fields, Send history, CampaignRecipientState, SuppressionEntry,
//   screening decisions, and email verification checks are never modified here.
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import prisma from "../db.js";
import { audit } from "../lib/audit.js";
import { AppError } from "../middleware/error-handler.js";
import { personDetailInclude, toPersonDetailDto } from "../lib/serialize.js";
import type {
  AddPersonEmailInput,
  CreatePersonInput,
  PersonDetailDto,
  UpdatePersonEmailInput,
  UpdatePersonInput,
} from "../../shared/types.js";

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function maskEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.indexOf("@");
  if (at <= 0) return "***";
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (local.length <= 1) return `*@${domain}`;
  return `${local[0]}***@${domain}`;
}

function assertNotRolePrimary(type: string, isPrimary: boolean, message?: string): void {
  if (isPrimary && type === "ROLE") {
    throw AppError.badRequest(
      "ROLE_EMAIL_CANNOT_BE_PRIMARY",
      message ?? "Role/shared inbox addresses cannot be set as a person's primary email."
    );
  }
}

function isUniqueConstraintError(err: unknown): err is Prisma.PrismaClientKnownRequestError {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

function isTargetEmailConflict(err: Prisma.PrismaClientKnownRequestError): boolean {
  const target = err.meta?.target;
  const targets = Array.isArray(target) ? target.map((t) => String(t).toLowerCase()) : [String(target ?? "").toLowerCase()];
  if (targets.some((t) => t.includes("one_primary_per_person") || t.includes("isprimary"))) {
    return false;
  }
  return targets.some((t) => t === "email" || t.includes("email_key"));
}

function mapEmailUniqueError(err: unknown): never {
  if (isUniqueConstraintError(err)) {
    if (isTargetEmailConflict(err)) {
      throw AppError.conflict(
        "EMAIL_ALREADY_ASSIGNED",
        "That email address is already assigned to a person record."
      );
    }
    throw AppError.conflict(
      "PRIMARY_EMAIL_CONFLICT",
      "A concurrent primary email change occurred. Refresh and try again."
    );
  }
  throw err;
}

async function lockPersonRow(tx: Prisma.TransactionClient, personId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "persons" WHERE "id" = ${personId} FOR UPDATE
  `;
  if (!rows.length) {
    throw AppError.notFound("PERSON_NOT_FOUND", "That person no longer exists.");
  }
}

async function loadPersonDetail(
  tx: Prisma.TransactionClient,
  personId: string
): Promise<PersonDetailDto> {
  const person = await tx.person.findUnique({
    where: { id: personId },
    include: personDetailInclude,
  });
  if (!person) {
    throw AppError.notFound("PERSON_NOT_FOUND", "That person no longer exists.");
  }
  return toPersonDetailDto(person);
}

export async function createPerson(
  req: Request | null,
  input: CreatePersonInput,
  actorUserId?: string
): Promise<PersonDetailDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      let existingEmailOwnerId: string | null = null;
      const initialEmail = input.primaryEmail
        ? {
            email: normalizeEmail(input.primaryEmail.email),
            type: input.primaryEmail.type,
          }
        : null;

      if (initialEmail) {
        assertNotRolePrimary(initialEmail.type, true);
        const existing = await tx.personEmailAddress.findUnique({
          where: { email: initialEmail.email },
          select: { id: true, personId: true },
        });
        if (existing) {
          existingEmailOwnerId = existing.personId;
          throw AppError.conflict(
            "EMAIL_ALREADY_ASSIGNED",
            "That email address is already assigned to another person.",
            { existingPersonId: existingEmailOwnerId }
          );
        }
      }

      if (input.contactId) {
        const contact = await tx.contact.findUnique({
          where: { id: input.contactId },
          select: { id: true, personId: true },
        });
        if (!contact) {
          throw AppError.notFound("CONTACT_NOT_FOUND", "That contact no longer exists.");
        }
        if (contact.personId) {
          throw AppError.conflict(
            "CONTACT_ALREADY_LINKED",
            "This contact is already linked to a person record.",
            { existingPersonId: contact.personId }
          );
        }
      }

      const person = await tx.person.create({
        data: {
          displayName: input.displayName ?? null,
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
          company: input.company ?? null,
          title: input.title ?? null,
          phone: input.phone ?? null,
          notes: input.notes ?? null,
          createdById: actorUserId ?? req?.user?.id ?? null,
        },
        select: { id: true },
      });

      if (initialEmail) {
        await tx.personEmailAddress.create({
          data: {
            personId: person.id,
            email: initialEmail.email,
            type: initialEmail.type,
            isPrimary: true,
            status: "UNVERIFIED",
          },
        });
      }

      if (input.contactId) {
        const linked = await tx.contact.updateMany({
          where: { id: input.contactId, personId: null },
          data: { personId: person.id },
        });
        if (linked.count === 0) {
          const current = await tx.contact.findUnique({
            where: { id: input.contactId },
            select: { personId: true },
          });
          throw AppError.conflict(
            "CONTACT_ALREADY_LINKED",
            "This contact was linked to another person by a concurrent request.",
            current?.personId ? { existingPersonId: current.personId } : undefined
          );
        }
      }

      await audit(
        req,
        {
          action: "person.created",
          entityType: "Person",
          entityId: person.id,
          metadata: {
            hasInitialEmail: Boolean(initialEmail),
            initialEmailType: initialEmail?.type ?? null,
            linkedContactId: input.contactId ?? null,
          },
        },
        tx
      );

      return loadPersonDetail(tx, person.id);
    });
  } catch (err) {
    mapEmailUniqueError(err);
  }
}

export async function updatePerson(
  req: Request | null,
  personId: string,
  input: UpdatePersonInput
): Promise<PersonDetailDto> {
  return prisma.$transaction(async (tx) => {
    await lockPersonRow(tx, personId);

    const existing = await tx.person.findUnique({
      where: { id: personId },
      select: {
        displayName: true,
        firstName: true,
        lastName: true,
        company: true,
        title: true,
        phone: true,
        notes: true,
      },
    });
    if (!existing) {
      throw AppError.notFound("PERSON_NOT_FOUND", "That person no longer exists.");
    }

    const data: Prisma.PersonUpdateInput = {};
    const changedFields: string[] = [];

    const assign = (key: keyof UpdatePersonInput) => {
      if (input[key] !== undefined) {
        const nextValue = input[key] ?? null;
        if (nextValue !== existing[key]) {
          data[key] = nextValue;
          changedFields.push(key);
        }
      }
    };

    assign("displayName");
    assign("firstName");
    assign("lastName");
    assign("company");
    assign("title");
    assign("phone");
    assign("notes");

    if (changedFields.length > 0) {
      await tx.person.update({
        where: { id: personId },
        data,
        select: { id: true },
      });

      await audit(
        req,
        {
          action: "person.updated",
          entityType: "Person",
          entityId: personId,
          metadata: { changedFields },
        },
        tx
      );
    }

    return loadPersonDetail(tx, personId);
  });
}

export async function linkContactToPerson(
  req: Request | null,
  personId: string,
  contactId: string
): Promise<PersonDetailDto> {
  return prisma.$transaction(async (tx) => {
    await lockPersonRow(tx, personId);

    const contact = await tx.contact.findUnique({
      where: { id: contactId },
      select: { id: true, email: true, personId: true },
    });
    if (!contact) {
      throw AppError.notFound("CONTACT_NOT_FOUND", "That contact no longer exists.");
    }

    // Idempotent when already linked to this exact person.
    if (contact.personId === personId) {
      return loadPersonDetail(tx, personId);
    }

    if (contact.personId !== null) {
      throw AppError.conflict(
        "CONTACT_ALREADY_LINKED",
        "This contact is already linked to a different person. Unlink it explicitly before reassigning.",
        { existingPersonId: contact.personId }
      );
    }

    const updated = await tx.contact.updateMany({
      where: { id: contactId, personId: null },
      data: { personId },
    });

    if (updated.count === 0) {
      const fresh = await tx.contact.findUnique({
        where: { id: contactId },
        select: { personId: true },
      });
      if (fresh?.personId === personId) {
        return loadPersonDetail(tx, personId);
      }
      throw AppError.conflict(
        "CONTACT_ALREADY_LINKED",
        "This contact was linked to a different person by a concurrent request.",
        fresh?.personId ? { existingPersonId: fresh.personId } : undefined
      );
    }

    await audit(
      req,
      {
        action: "person.contact_linked",
        entityType: "Person",
        entityId: personId,
        metadata: {
          contactId: contact.id,
          emailMasked: maskEmail(contact.email),
        },
      },
      tx
    );

    return loadPersonDetail(tx, personId);
  });
}

export async function unlinkContactFromPerson(
  req: Request | null,
  personId: string,
  contactId: string
): Promise<PersonDetailDto> {
  return prisma.$transaction(async (tx) => {
    await lockPersonRow(tx, personId);

    const contact = await tx.contact.findUnique({
      where: { id: contactId },
      select: { id: true, email: true, personId: true },
    });
    if (!contact) {
      throw AppError.notFound("CONTACT_NOT_FOUND", "That contact no longer exists.");
    }
    if (contact.personId !== personId) {
      throw AppError.conflict(
        "CONTACT_NOT_LINKED_TO_PERSON",
        "This contact is not linked to the specified person.",
        contact.personId ? { existingPersonId: contact.personId } : undefined
      );
    }

    const updated = await tx.contact.updateMany({
      where: { id: contactId, personId },
      data: { personId: null },
    });
    if (updated.count === 0) {
      throw AppError.conflict(
        "CONTACT_NOT_LINKED_TO_PERSON",
        "This contact is no longer linked to the specified person."
      );
    }

    await audit(
      req,
      {
        action: "person.contact_unlinked",
        entityType: "Person",
        entityId: personId,
        metadata: {
          contactId: contact.id,
          emailMasked: maskEmail(contact.email),
        },
      },
      tx
    );

    return loadPersonDetail(tx, personId);
  });
}

export async function addPersonEmail(
  req: Request | null,
  personId: string,
  input: AddPersonEmailInput
): Promise<PersonDetailDto> {
  const email = normalizeEmail(input.email);
  assertNotRolePrimary(input.type, input.isPrimary);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockPersonRow(tx, personId);

      const existing = await tx.personEmailAddress.findUnique({
        where: { email },
        select: { id: true, personId: true },
      });
      if (existing) {
        const samePerson = existing.personId === personId;
        throw AppError.conflict(
          "EMAIL_ALREADY_ASSIGNED",
          samePerson
            ? "That email address is already linked to this person."
            : "That email address is already assigned to another person.",
          { existingPersonId: existing.personId }
        );
      }

      if (input.isPrimary) {
        await tx.personEmailAddress.updateMany({
          where: { personId, isPrimary: true },
          data: { isPrimary: false },
        });
      }

      const created = await tx.personEmailAddress.create({
        data: {
          personId,
          email,
          type: input.type,
          isPrimary: input.isPrimary,
          status: "UNVERIFIED",
        },
        select: { id: true },
      });

      await audit(
        req,
        {
          action: "person.email_added",
          entityType: "PersonEmailAddress",
          entityId: created.id,
          metadata: {
            personId,
            emailId: created.id,
            emailMasked: maskEmail(email),
            type: input.type,
            isPrimary: input.isPrimary,
          },
        },
        tx
      );

      return loadPersonDetail(tx, personId);
    });
  } catch (err) {
    mapEmailUniqueError(err);
  }
}

export async function updatePersonEmail(
  req: Request | null,
  personId: string,
  emailId: string,
  input: UpdatePersonEmailInput
): Promise<PersonDetailDto> {
  return prisma.$transaction(async (tx) => {
    await lockPersonRow(tx, personId);

    const existing = await tx.personEmailAddress.findFirst({
      where: { id: emailId, personId },
      select: { id: true, email: true, type: true, isPrimary: true },
    });
    if (!existing) {
      throw AppError.notFound("EMAIL_NOT_FOUND", "That email address does not belong to this person.");
    }

    if (existing.type === input.type) {
      return loadPersonDetail(tx, personId);
    }

    assertNotRolePrimary(
      input.type,
      existing.isPrimary,
      "Choose a different primary email before changing this address to ROLE."
    );

    await tx.personEmailAddress.update({
      where: { id: emailId },
      data: { type: input.type },
      select: { id: true },
    });

    await audit(
      req,
      {
        action: "person.email_updated",
        entityType: "PersonEmailAddress",
        entityId: emailId,
        metadata: {
          personId,
          emailId: existing.id,
          emailMasked: maskEmail(existing.email),
          previousType: existing.type,
          type: input.type,
        },
      },
      tx
    );

    return loadPersonDetail(tx, personId);
  });
}

export async function setPrimaryPersonEmail(
  req: Request | null,
  personId: string,
  emailId: string
): Promise<PersonDetailDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Serialize concurrent primary-email switches on the same Person row.
      await lockPersonRow(tx, personId);

      const target = await tx.personEmailAddress.findFirst({
        where: { id: emailId, personId },
        select: { id: true, email: true, type: true, isPrimary: true },
      });
      if (!target) {
        throw AppError.notFound("EMAIL_NOT_FOUND", "That email address does not belong to this person.");
      }

      if (target.isPrimary) {
        return loadPersonDetail(tx, personId);
      }

      assertNotRolePrimary(target.type, true);

      const previousPrimary = await tx.personEmailAddress.findFirst({
        where: { personId, isPrimary: true },
        select: { id: true, email: true },
      });

      await tx.personEmailAddress.updateMany({
        where: { personId, isPrimary: true },
        data: { isPrimary: false },
      });

      await tx.personEmailAddress.update({
        where: { id: emailId },
        data: { isPrimary: true },
        select: { id: true },
      });

      await audit(
        req,
        {
          action: "person.primary_email_changed",
          entityType: "Person",
          entityId: personId,
          metadata: {
            previousEmailId: previousPrimary?.id ?? null,
            previousEmailMasked: previousPrimary ? maskEmail(previousPrimary.email) : null,
            newEmailId: target.id,
            newEmailMasked: maskEmail(target.email),
          },
        },
        tx
      );

      return loadPersonDetail(tx, personId);
    });
  } catch (err) {
    mapEmailUniqueError(err);
  }
}
