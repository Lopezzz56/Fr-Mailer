// Explicit Person & Linked Emails management inside ContactDrawer (PR #7B).
import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api";
import { useInvalidate, usePerson, usePersons } from "../../lib/queries";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { SelectField, TextField } from "../ui/Field";
import { Callout } from "../ui/Feedback";
import { useToast } from "../ui/Toast";
import { canCreatePersonFromContact } from "./contact-edit-state";
import {
  buildCreatePersonFormSession,
  refreshCreatePersonFormSession,
  type CreatePersonFormState,
} from "./person-defaults";
import {
  PERSON_EMAIL_TYPES,
  PERSON_EMAIL_TYPE_LABELS,
  type ContactDto,
  type PersonEmailAddressDto,
  type PersonEmailType,
} from "@shared/types";

const EMAIL_TYPE_OPTIONS = PERSON_EMAIL_TYPES.map((t) => ({
  value: t,
  label: PERSON_EMAIL_TYPE_LABELS[t],
}));

interface Props {
  contact: ContactDto;
  editable: boolean;
  contactDirty: boolean;
  contactSaving: boolean;
}

export function PersonSection({ contact, editable, contactDirty, contactSaving }: Props) {
  const invalidate = useInvalidate();
  const toast = useToast();
  const canCreatePerson = canCreatePersonFromContact(contactDirty, contactSaving);

  const [mode, setMode] = useState<"idle" | "create" | "link" | "edit" | "add_email">("idle");
  const [error, setError] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [confirmPrimaryId, setConfirmPrimaryId] = useState<string | null>(null);

  const [createSession, setCreateSession] = useState(() => buildCreatePersonFormSession(contact));
  const createForm = createSession.values;
  const setCreateForm = (action: CreatePersonFormState | ((current: CreatePersonFormState) => CreatePersonFormState)) =>
    setCreateSession((current) => ({
      ...current,
      values: typeof action === "function" ? action(current.values) : action,
    }));

  useEffect(() => {
    if (mode === "create") {
      setCreateSession((current) => refreshCreatePersonFormSession(current, contact));
    }
  }, [contact, mode]);

  const openCreate = () => {
    if (!canCreatePerson) return;
    setCreateSession(buildCreatePersonFormSession(contact));
    setError(null);
    setMode("create");
  };

  // Link existing person search
  const [search, setSearch] = useState("");
  const personSearch = usePersons({ search, enabled: mode === "link" });

  // Edit person form
  const personDetail = usePerson(contact.person?.id ?? null);
  const [editForm, setEditForm] = useState({
    displayName: "",
    firstName: "",
    lastName: "",
    company: "",
    title: "",
    phone: "",
    notes: "",
  });

  // Add email form
  const [newEmail, setNewEmail] = useState("");
  const [newEmailType, setNewEmailType] = useState<PersonEmailType>("WORK");
  const [newEmailPrimary, setNewEmailPrimary] = useState(false);

  const refresh = async () => {
    await invalidate("contacts", "lists", "persons");
  };

  const reset = () => {
    setMode("idle");
    setError(null);
    setConfirmUnlink(false);
    setConfirmPrimaryId(null);
  };

  const createPerson = useMutation({
    mutationFn: () => {
      if (!canCreatePerson) throw new Error("Save your Contact changes before creating a Person.");
      return api.post("/api/persons", {
        displayName: createForm.displayName || null,
        firstName: createForm.firstName || null,
        lastName: createForm.lastName || null,
        company: createForm.company || null,
        title: createForm.title || null,
        phone: createForm.phone || null,
        contactId: contact.id,
        ...(createForm.includeEmail && createForm.email.trim()
          ? { primaryEmail: { email: createForm.email.trim(), type: createForm.emailType } }
          : {}),
      });
    },
    onSuccess: async () => {
      await refresh();
      reset();
      toast.success("Person created and linked");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const linkPerson = useMutation({
    mutationFn: (personId: string) =>
      api.post(`/api/persons/${personId}/contacts/link`, { contactId: contact.id }),
    onSuccess: async () => {
      await refresh();
      reset();
      toast.success("Contact linked to person");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const unlinkPerson = useMutation({
    mutationFn: () =>
      api.post(`/api/persons/${contact.person!.id}/contacts/unlink`, { contactId: contact.id }),
    onSuccess: async () => {
      await refresh();
      reset();
      toast.success("Contact unlinked", "Contact record and campaign history were preserved.");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const updatePerson = useMutation({
    mutationFn: () =>
      api.patch(`/api/persons/${contact.person!.id}`, {
        displayName: editForm.displayName || null,
        firstName: editForm.firstName || null,
        lastName: editForm.lastName || null,
        company: editForm.company || null,
        title: editForm.title || null,
        phone: editForm.phone || null,
        notes: editForm.notes || null,
      }),
    onSuccess: async () => {
      await refresh();
      reset();
      toast.success("Person updated");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const addEmail = useMutation({
    mutationFn: () =>
      api.post(`/api/persons/${contact.person!.id}/emails`, {
        email: newEmail.trim(),
        type: newEmailType,
        isPrimary: newEmailPrimary,
      }),
    onSuccess: async () => {
      await refresh();
      setNewEmail("");
      setNewEmailType("WORK");
      setNewEmailPrimary(false);
      reset();
      toast.success("Email address added");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const updateEmailType = useMutation({
    mutationFn: ({ emailId, type }: { emailId: string; type: PersonEmailType }) =>
      api.patch(`/api/persons/${contact.person!.id}/emails/${emailId}`, { type }),
    onSuccess: async () => {
      await refresh();
      toast.success("Email type updated");
    },
    onError: (err) => toast.error("Couldn't update email type", errorMessage(err)),
  });

  const setPrimary = useMutation({
    mutationFn: (emailId: string) =>
      api.post(`/api/persons/${contact.person!.id}/emails/${emailId}/primary`),
    onSuccess: async () => {
      await refresh();
      setConfirmPrimaryId(null);
      toast.success("Primary email updated");
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const openEdit = () => {
    const p = personDetail.data?.data ?? contact.person;
    if (!p) return;
    setEditForm({
      displayName: p.displayName ?? "",
      firstName: p.firstName ?? "",
      lastName: p.lastName ?? "",
      company: p.company ?? "",
      title: p.title ?? "",
      phone: p.phone ?? "",
      notes: (personDetail.data?.data?.notes ?? ""),
    });
    setError(null);
    setMode("edit");
  };

  if (!contact.person) {
    return (
      <section className="space-y-3 rounded-lg border border-line bg-surface-muted/30 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold">Person &amp; Linked Emails</h3>
            <p className="text-xs text-ink-faint">Not linked to a person record yet.</p>
          </div>
          {editable && mode === "idle" && (
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="secondary" disabled={!canCreatePerson} onClick={openCreate}>
                Create person
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setError(null); setMode("link"); }}>
                Link existing
              </Button>
            </div>
          )}
        </div>

        {editable && !canCreatePerson && mode !== "create" && (
          <p className="text-xs text-amber-700">Save your Contact changes before creating a Person.</p>
        )}

        {error && <Callout tone="danger">{error}</Callout>}

        {editable && mode === "create" && (
          <div className="space-y-3 rounded-md border border-line bg-surface p-3">
            {!canCreatePerson && (
              <p className="text-xs text-amber-700">Save your Contact changes before creating a Person.</p>
            )}
            <div className="grid gap-2.5 sm:grid-cols-2">
              <TextField
                label="Display name"
                value={createForm.displayName}
                onChange={(e) => setCreateForm({ ...createForm, displayName: e.target.value })}
              />
              <TextField
                label="Company"
                value={createForm.company}
                onChange={(e) => setCreateForm({ ...createForm, company: e.target.value })}
              />
              <TextField
                label="First name"
                value={createForm.firstName}
                onChange={(e) => setCreateForm({ ...createForm, firstName: e.target.value })}
              />
              <TextField
                label="Last name"
                value={createForm.lastName}
                onChange={(e) => setCreateForm({ ...createForm, lastName: e.target.value })}
              />
            </div>
            <label className="flex items-center gap-2 text-xs text-ink-subtle">
              <input
                type="checkbox"
                checked={createForm.includeEmail && createForm.emailType !== "ROLE"}
                disabled={createForm.emailType === "ROLE"}
                onChange={(e) => setCreateForm({ ...createForm, includeEmail: e.target.checked })}
              />
              Also add <span className="font-medium text-ink">{createForm.email}</span> as primary email
            </label>
            <SelectField
              label="Email type"
              value={createForm.emailType}
              onChange={(e) => {
                const nextType = e.target.value as PersonEmailType;
                setCreateForm({
                  ...createForm,
                  emailType: nextType,
                  includeEmail: nextType === "ROLE" ? false : createForm.includeEmail,
                });
              }}
              options={EMAIL_TYPE_OPTIONS}
            />
            {createForm.emailType === "ROLE" && (
              <p className="text-[11px] text-ink-faint">
                Role/shared inboxes cannot be set as a person&apos;s primary email. Create the person first, then add it as a secondary ROLE address.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={reset}>Cancel</Button>
              <Button size="sm" variant="primary" disabled={!canCreatePerson} loading={createPerson.isPending} onClick={() => createPerson.mutate()}>
                Create &amp; link
              </Button>
            </div>
          </div>
        )}

        {editable && mode === "link" && (
          <div className="space-y-2.5 rounded-md border border-line bg-surface p-3">
            <TextField
              label="Search people"
              placeholder="Name, company, or email..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {personSearch.isPending ? (
              <p className="text-xs text-ink-faint">Searching...</p>
            ) : personSearch.isError ? (
              <Callout tone="danger" title="Could not search people">
                <p className="mt-0.5 text-xs">{errorMessage(personSearch.error)}</p>
                <div className="mt-2">
                  <Button size="sm" variant="secondary" onClick={() => personSearch.refetch()}>
                    Retry
                  </Button>
                </div>
              </Callout>
            ) : personSearch.data?.data && personSearch.data.data.length > 0 ? (
              <ul className="max-h-48 divide-y divide-line overflow-y-auto rounded-md border border-line">
                {personSearch.data.data.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">
                        {p.displayName || [p.firstName, p.lastName].filter(Boolean).join(" ") || "Unnamed person"}
                      </p>
                      <p className="truncate text-ink-faint">
                        {[p.company, `${p.emailCount} email(s)`].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={linkPerson.isPending}
                      onClick={() => linkPerson.mutate(p.id)}
                    >
                      Link
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-faint">No matching person records found.</p>
            )}
            <div className="flex justify-end">
              <Button size="sm" onClick={reset}>Cancel</Button>
            </div>
          </div>
        )}
      </section>
    );
  }

  const emails: PersonEmailAddressDto[] = contact.linkedEmails ?? personDetail.data?.data?.emailAddresses ?? [];
  const p = contact.person;

  return (
    <section className="space-y-3 rounded-lg border border-line bg-surface-muted/30 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold">Person &amp; Linked Emails</h3>
          <p className="truncate text-xs text-ink-subtle">
            {p.displayName || [p.firstName, p.lastName].filter(Boolean).join(" ") || "Unnamed person"}
            {p.company ? ` · ${p.company}` : ""}
            {p.title ? ` (${p.title})` : ""}
          </p>
        </div>
        <span className="shrink-0 text-[11px] font-medium text-ink-muted">
          {p.emailCount} {p.emailCount === 1 ? "email" : "emails"}
        </span>
      </div>

      {editable && mode === "idle" && !confirmUnlink && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={personDetail.isPending} onClick={openEdit}>Edit person</Button>
          <Button size="sm" variant="secondary" onClick={() => { setError(null); setMode("add_email"); }}>Add email</Button>
          <Button size="sm" variant="ghost" onClick={() => { setError(null); setConfirmUnlink(true); }}>Unlink contact</Button>
        </div>
      )}

      {error && <Callout tone="danger">{error}</Callout>}

      {confirmUnlink && (
        <Callout tone="warning" title="Unlink this contact from the person record?">
          <p className="mt-1 text-xs">
            The contact record, list memberships, send history, and suppressions are preserved.
          </p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" onClick={() => setConfirmUnlink(false)}>Cancel</Button>
            <Button size="sm" variant="danger" loading={unlinkPerson.isPending} onClick={() => unlinkPerson.mutate()}>
              Confirm unlink
            </Button>
          </div>
        </Callout>
      )}

      {editable && mode === "edit" && (
        <div className="space-y-2.5 rounded-md border border-line bg-surface p-3">
          <div className="grid gap-2.5 sm:grid-cols-2">
            <TextField label="Display name" value={editForm.displayName} onChange={(e) => setEditForm({ ...editForm, displayName: e.target.value })} />
            <TextField label="Company" value={editForm.company} onChange={(e) => setEditForm({ ...editForm, company: e.target.value })} />
            <TextField label="First name" value={editForm.firstName} onChange={(e) => setEditForm({ ...editForm, firstName: e.target.value })} />
            <TextField label="Last name" value={editForm.lastName} onChange={(e) => setEditForm({ ...editForm, lastName: e.target.value })} />
            <TextField label="Title" value={editForm.title} onChange={(e) => setEditForm({ ...editForm, title: e.target.value })} />
            <TextField label="Phone" value={editForm.phone} onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })} />
            <TextField label="Notes" containerClassName="sm:col-span-2" value={editForm.notes} onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })} />
          </div>
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={reset}>Cancel</Button>
            <Button size="sm" variant="primary" loading={updatePerson.isPending} onClick={() => updatePerson.mutate()}>
              Save person
            </Button>
          </div>
        </div>
      )}

      {editable && mode === "add_email" && (
        <div className="space-y-2.5 rounded-md border border-line bg-surface p-3">
          <TextField label="Email address" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="name@company.com" />
          <SelectField
            label="Type"
            value={newEmailType}
            onChange={(e) => {
              const nextType = e.target.value as PersonEmailType;
              setNewEmailType(nextType);
              if (nextType === "ROLE") setNewEmailPrimary(false);
            }}
            options={EMAIL_TYPE_OPTIONS}
          />
          {newEmailType === "ROLE" && (
            <p className="text-[11px] text-ink-faint">
              Role/shared inboxes (e.g. info@, reservations@) are stored as metadata only, are never treated as individual human identities, and cannot be set as primary.
            </p>
          )}
          <label className="flex items-center gap-2 text-xs text-ink-subtle">
            <input
              type="checkbox"
              checked={newEmailPrimary && newEmailType !== "ROLE"}
              disabled={newEmailType === "ROLE"}
              onChange={(e) => setNewEmailPrimary(e.target.checked)}
            />
            Set as primary email
          </label>
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={reset}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={!newEmail.trim()} loading={addEmail.isPending} onClick={() => addEmail.mutate()}>
              Add email
            </Button>
          </div>
        </div>
      )}

      <p className="text-[11px] text-ink-faint">
        Address statuses below are stored on the person record and are separate from the contact&apos;s latest email verification check above.
      </p>

      {emails.length > 0 && (
        <ul className="space-y-1.5">
          {emails.map((em) => {
            const isCurrent = em.email.toLowerCase() === contact.email.toLowerCase();
            return (
              <li
                key={em.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium text-ink">{em.email}</span>
                  {isCurrent && <span className="text-[10px] font-medium text-ink-faint">(current)</span>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {em.isPrimary && <Badge tone="brand">Primary</Badge>}
                  {editable ? (
                    <select
                      aria-label={`Type for ${em.email}`}
                      className="rounded border border-line bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
                      value={em.type}
                      onChange={(e) =>
                        updateEmailType.mutate({ emailId: em.id, type: e.target.value as PersonEmailType })
                      }
                    >
                      {PERSON_EMAIL_TYPES.map((t) => (
                        <option key={t} value={t} disabled={em.isPrimary && t === "ROLE"}>{t}</option>
                      ))}
                    </select>
                  ) : (
                    <span className="rounded border border-line bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                      {em.type}
                    </span>
                  )}
                  <Badge
                    tone={
                      em.status === "ACTIVE"
                        ? "success"
                        : em.status === "INVALID" || em.status === "BOUNCED"
                        ? "danger"
                        : "neutral"
                    }
                  >
                    {em.status}
                  </Badge>
                  {editable && !em.isPrimary && em.type !== "ROLE" && (
                    confirmPrimaryId === em.id ? (
                      <span className="inline-flex items-center gap-1">
                        <Button size="sm" variant="primary" loading={setPrimary.isPending} onClick={() => setPrimary.mutate(em.id)}>
                          Confirm
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirmPrimaryId(null)}>
                          Cancel
                        </Button>
                      </span>
                    ) : (
                      <button
                        className="text-[10px] font-medium text-brand hover:underline"
                        onClick={() => setConfirmPrimaryId(em.id)}
                      >
                        Set primary
                      </button>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
