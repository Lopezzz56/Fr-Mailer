import { describe, expect, it } from "vitest";
import {
  acceptContactEditSnapshot,
  buildContactEditSnapshot,
  canCreatePersonFromContact,
  isContactEditDirty,
  isContactEditSnapshotCurrent,
  refreshContactEditState,
  type ContactEditState,
  type ContactEditSource,
} from "./contact-edit-state";

function contact(overrides: Partial<ContactEditSource> = {}): ContactEditSource {
  return {
    id: "contact-1",
    email: "asha@hotel.test",
    firstName: "Asha",
    lastName: "Mehta",
    company: "Old Hotel",
    title: "Manager",
    phone: "111-1111",
    hotelSegment: "Boutique",
    contactPersona: "Decision Maker",
    customFields: { region: "West" },
    ...overrides,
  };
}

function editState(savedContact: ContactEditSource): ContactEditState {
  const saved = buildContactEditSnapshot(savedContact);
  return { form: { ...saved.values }, custom: { ...saved.custom }, saved };
}

function isDirty(state: ContactEditState): boolean {
  return isContactEditDirty(state.form, state.custom, state.saved, "contact-1");
}

describe("Contact edit state for Person creation", () => {
  it("blocks Person creation while Contact edits are dirty", () => {
    const state = editState(contact());
    state.form = { ...state.form!, company: "Unsaved Hotel" };

    expect(isDirty(state)).toBe(true);
    expect(canCreatePersonFromContact(isDirty(state), false)).toBe(false);
  });

  it("blocks Person creation while the Contact save is pending", () => {
    const state = editState(contact());

    expect(isDirty(state)).toBe(false);
    expect(canCreatePersonFromContact(isDirty(state), true)).toBe(false);
  });

  it("keeps creation blocked after a failed save and preserves the unsaved draft", () => {
    const state = editState(contact());
    state.form = { ...state.form!, company: "Unsaved Hotel" };

    const afterFailure = refreshContactEditState(state, buildContactEditSnapshot(contact()));

    expect(afterFailure).toBe(state);
    expect(afterFailure.form?.company).toBe("Unsaved Hotel");
    expect(canCreatePersonFromContact(isDirty(afterFailure), false)).toBe(false);
  });

  it("blocks briefly when the Contact query has newer data than the saved form snapshot", () => {
    const state = editState(contact());
    const latestSnapshot = buildContactEditSnapshot(contact({ company: "Latest Hotel" }));

    expect(isContactEditSnapshotCurrent(state.saved, latestSnapshot)).toBe(false);
    expect(
      canCreatePersonFromContact(
        isDirty(state) || !isContactEditSnapshotCurrent(state.saved, latestSnapshot),
        false
      )
    ).toBe(false);

    const refreshed = refreshContactEditState(state, latestSnapshot);
    expect(isContactEditSnapshotCurrent(refreshed.saved, latestSnapshot)).toBe(true);
    expect(
      canCreatePersonFromContact(
        isDirty(refreshed) || !isContactEditSnapshotCurrent(refreshed.saved, latestSnapshot),
        false
      )
    ).toBe(true);
  });

  it("preserves a dirty draft during background refetch and enables creation only with refreshed values", () => {
    const state = editState(contact());
    state.form = { ...state.form!, company: "Unsaved Hotel" };
    const latestContact = contact({
      company: "Latest Hotel",
      email: "asha@latest-hotel.test",
    });

    const afterBackgroundRefetch = refreshContactEditState(
      state,
      buildContactEditSnapshot(latestContact)
    );
    expect(afterBackgroundRefetch).toBe(state);
    expect(afterBackgroundRefetch.form?.company).toBe("Unsaved Hotel");
    expect(canCreatePersonFromContact(isDirty(afterBackgroundRefetch), false)).toBe(false);

    const refreshedSnapshot = buildContactEditSnapshot(latestContact);
    const afterSuccessfulSaveAndRefetch: ContactEditState = acceptContactEditSnapshot(refreshedSnapshot);
    expect(isDirty(afterSuccessfulSaveAndRefetch)).toBe(false);
    expect(canCreatePersonFromContact(isDirty(afterSuccessfulSaveAndRefetch), false)).toBe(true);
    expect(afterSuccessfulSaveAndRefetch.saved?.values.email).toBe("asha@latest-hotel.test");
  });
});
