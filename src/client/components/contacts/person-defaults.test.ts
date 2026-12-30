import { describe, it, expect } from "vitest";
import {
  buildCreatePersonFormSession,
  refreshCreatePersonFormSession,
} from "./person-defaults";

describe("PersonSection — buildCreatePersonDefaults", () => {
  it("refreshes untouched defaults and preserves Person form edits on Contact refetch", () => {
    const initial = {
      firstName: "Asha",
      lastName: "Mehta",
      company: "Old Hotel",
      title: "Manager",
      phone: "111-1111",
      email: "old@hotel.com",
    };
    const updated = {
      firstName: "Asha",
      lastName: "Kapoor",
      company: "New Resort",
      title: "General Manager",
      phone: "222-2222",
      email: "new@resort.com",
    };

    const session = buildCreatePersonFormSession(initial);
    const inProgress = {
      ...session,
      values: { ...session.values, displayName: "Custom Person Name", includeEmail: true },
    };
    const refreshed = refreshCreatePersonFormSession(inProgress, updated);

    expect(refreshed.values).toEqual({
      displayName: "Custom Person Name",
      firstName: "Asha",
      lastName: "Kapoor",
      company: "New Resort",
      title: "General Manager",
      phone: "222-2222",
      email: "new@resort.com",
      emailType: "WORK",
      includeEmail: true,
    });
    expect(refreshed.defaults).toEqual({
      displayName: "Asha Kapoor",
      firstName: "Asha",
      lastName: "Kapoor",
      company: "New Resort",
      title: "General Manager",
      phone: "222-2222",
      email: "new@resort.com",
      emailType: "WORK",
      includeEmail: false,
    });
  });

  it("handles null optional fields cleanly", () => {
    const defaults = buildCreatePersonFormSession({
      firstName: null,
      lastName: null,
      company: null,
      title: null,
      phone: null,
      email: "solo@hotel.com",
    }).values;
    expect(defaults.displayName).toBe("");
    expect(defaults.firstName).toBe("");
    expect(defaults.lastName).toBe("");
    expect(defaults.company).toBe("");
    expect(defaults.title).toBe("");
    expect(defaults.phone).toBe("");
    expect(defaults.email).toBe("solo@hotel.com");
    expect(defaults.includeEmail).toBe(false);
    expect(defaults.emailType).toBe("WORK");
  });
});
