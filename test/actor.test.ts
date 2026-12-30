import { describe, expect, it } from "vitest";
import { can, isOwner, PERMISSIONS, reachable, reachableSomewhere, require, requireOwner } from "../src/auth/actor";
import { agent, appErrorSync, owner } from "./helpers";

describe("actors", () => {
  it("lets the owner do everything everywhere", () => {
    expect(isOwner(owner())).toBe(true);
    requireOwner(owner());
    require(owner(), "any-project", ...PERMISSIONS);
    for (const permission of PERMISSIONS) {
      expect(can(owner(), "any-project", permission)).toBe(true);
      expect(reachable(owner(), permission)).toBeNull();
    }
  });

  it("gives an agent only what was granted, per project, and no permission implies another", () => {
    for (const granted of PERMISSIONS) {
      const actor = agent({ a: [granted] });
      for (const permission of PERMISSIONS) {
        expect(can(actor, "a", permission)).toBe(permission === granted);
        expect(can(actor, "b", permission)).toBe(false);
      }
    }
  });

  it("refuses an agent with the same answer for an ungranted and an unknown project", () => {
    const actor = agent({ a: ["read"] });
    require(actor, "a", "read");
    const ungranted = appErrorSync(() => require(actor, "a", "read", "operate"));
    const unknown = appErrorSync(() => require(actor, "no-such-project", "operate"));
    expect(ungranted.status).toBe(403);
    expect(unknown.message).toBe(ungranted.message);
    expect(appErrorSync(() => requireOwner(actor)).status).toBe(403);
  });

  it("lists the projects an agent can reach with a permission", () => {
    const actor = agent({ a: ["read", "operate"], b: ["read"], c: [] });
    expect(reachable(actor, "read")).toEqual(["a", "b"]);
    expect(reachable(actor, "operate")).toEqual(["a"]);
    expect(reachable(actor, "manage")).toEqual([]);
    expect(reachableSomewhere(actor, "operate")).toEqual(["a"]);
    expect(reachableSomewhere(owner(), "manage")).toBeNull();
    expect(appErrorSync(() => reachableSomewhere(actor, "manage")).status).toBe(403);
  });
});
