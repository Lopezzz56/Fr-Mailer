import type { ContactDto, PersonEmailType } from "../../../shared/types.js";

export type CreatePersonContactFields = Pick<
  ContactDto,
  "firstName" | "lastName" | "company" | "title" | "phone" | "email"
>;

export interface CreatePersonFormState {
  displayName: string;
  firstName: string;
  lastName: string;
  company: string;
  title: string;
  phone: string;
  email: string;
  emailType: PersonEmailType;
  includeEmail: boolean;
}

export interface CreatePersonFormSession {
  values: CreatePersonFormState;
  defaults: CreatePersonFormState;
}

export function buildCreatePersonDefaults(contact: CreatePersonContactFields): CreatePersonFormState {
  return {
    displayName: [contact.firstName, contact.lastName].filter(Boolean).join(" "),
    firstName: contact.firstName ?? "",
    lastName: contact.lastName ?? "",
    company: contact.company ?? "",
    title: contact.title ?? "",
    phone: contact.phone ?? "",
    email: contact.email,
    emailType: "WORK",
    includeEmail: false,
  };
}

export function buildCreatePersonFormSession(contact: CreatePersonContactFields): CreatePersonFormSession {
  const defaults = buildCreatePersonDefaults(contact);
  return { values: defaults, defaults };
}

export function refreshCreatePersonFormSession(
  current: CreatePersonFormSession,
  contact: CreatePersonContactFields
): CreatePersonFormSession {
  const defaults = buildCreatePersonDefaults(contact);
  const previous = current.defaults;
  const values = current.values;

  return {
    defaults,
    values: {
      displayName: values.displayName === previous.displayName ? defaults.displayName : values.displayName,
      firstName: values.firstName === previous.firstName ? defaults.firstName : values.firstName,
      lastName: values.lastName === previous.lastName ? defaults.lastName : values.lastName,
      company: values.company === previous.company ? defaults.company : values.company,
      title: values.title === previous.title ? defaults.title : values.title,
      phone: values.phone === previous.phone ? defaults.phone : values.phone,
      email: values.email === previous.email ? defaults.email : values.email,
      emailType: values.emailType === previous.emailType ? defaults.emailType : values.emailType,
      includeEmail: values.includeEmail === previous.includeEmail ? defaults.includeEmail : values.includeEmail,
    },
  };
}
