import type { ContactDto } from "../../../shared/types.js";

export type ContactEditSource = Pick<
  ContactDto,
  "id" | "email" | "firstName" | "lastName" | "company" | "title" | "phone" | "hotelSegment" | "contactPersona" | "customFields"
>;

export interface ContactEditValues {
  email: string;
  firstName: string;
  lastName: string;
  company: string;
  title: string;
  phone: string;
  hotelSegment: string;
  contactPersona: string;
}

export interface ContactEditSnapshot {
  contactId: string;
  values: ContactEditValues;
  custom: Record<string, string>;
}

export interface ContactEditState {
  form: ContactEditValues | null;
  custom: Record<string, string>;
  saved: ContactEditSnapshot | null;
}

export function acceptContactEditSnapshot(snapshot: ContactEditSnapshot): ContactEditState {
  return { form: snapshot.values, custom: snapshot.custom, saved: snapshot };
}

export function buildContactEditSnapshot(contact: ContactEditSource): ContactEditSnapshot {
  return {
    contactId: contact.id,
    values: {
      email: contact.email,
      firstName: contact.firstName ?? "",
      lastName: contact.lastName ?? "",
      company: contact.company ?? "",
      title: contact.title ?? "",
      phone: contact.phone ?? "",
      hotelSegment: contact.hotelSegment ?? "",
      contactPersona: contact.contactPersona ?? "",
    },
    custom: contact.customFields,
  };
}

export function isContactEditDirty(
  form: ContactEditValues | null,
  custom: Record<string, string>,
  saved: ContactEditSnapshot | null,
  contactId: string
): boolean {
  if (!form) return false;
  if (!saved || saved.contactId !== contactId) return true;
  return (
    JSON.stringify(form) !== JSON.stringify(saved.values) ||
    JSON.stringify(custom) !== JSON.stringify(saved.custom)
  );
}

export function isContactEditSnapshotCurrent(
  saved: ContactEditSnapshot | null,
  incoming: ContactEditSnapshot
): boolean {
  return Boolean(
    saved &&
      saved.contactId === incoming.contactId &&
      JSON.stringify(saved.values) === JSON.stringify(incoming.values) &&
      JSON.stringify(saved.custom) === JSON.stringify(incoming.custom)
  );
}

export function refreshContactEditState(
  current: ContactEditState,
  incoming: ContactEditSnapshot
): ContactEditState {
  if (
    current.saved?.contactId === incoming.contactId &&
    isContactEditDirty(current.form, current.custom, current.saved, incoming.contactId)
  ) {
    return current;
  }

  return acceptContactEditSnapshot(incoming);
}

export function canCreatePersonFromContact(contactDirty: boolean, contactSavePending: boolean): boolean {
  return !contactDirty && !contactSavePending;
}
