import { describe, expect, it } from "vitest";
import { addPick, lineKey, payPhase, setPickQty } from "../DineIn.js";

describe("guest order lines", () => {
  it("keeps one line per item made the same way, whatever order the choices were tapped", () => {
    let lines = addPick([], "v1", ["b", "a"]);
    lines = addPick(lines, "v1", ["a", "b"]);
    lines = addPick(lines, "v1", []);
    expect(lines.map((l) => [l.key, l.qty])).toEqual([
      [lineKey("v1", ["a", "b"]), 2],
      ["v1", 1],
    ]);
    expect(setPickQty(lines, "v1", 0).length).toBe(1);
    expect(setPickQty(lines, "v1", 80).find((l) => l.key === "v1")!.qty).toBe(50);
  });
});

describe("paying by card on the kiosk", () => {
  const order = (paid: boolean, status: string, payment: string | null) => ({
    paid,
    status: status as "new" | "accepted" | "ready" | "collected" | "cancelled",
    payment: payment ? { id: "p", status: payment as "pending", amount: 1000, message: null } : null,
  });

  it("waits while the machine has not answered, even when it could not be reached", () => {
    expect(payPhase(null, true)).toBe("starting");
    expect(payPhase(order(false, "new", null), true)).toBe("starting");
    expect(payPhase(order(false, "new", "pending"), false)).toBe("waiting");
    expect(payPhase(order(false, "new", "unknown"), false)).toBe("waiting");
  });

  it("shows paid once the order is paid or the card approved, and failed after a decline", () => {
    expect(payPhase(order(true, "accepted", "approved"), false)).toBe("paid");
    expect(payPhase(order(false, "new", "approved"), false)).toBe("paid");
    expect(payPhase(order(true, "ready", "approved"), false)).toBe("paid");
    for (const p of ["declined", "cancelled", "failed"]) expect(payPhase(order(false, "new", p), false)).toBe("failed");
    // No payment and nothing starting (the start request itself was refused).
    expect(payPhase(order(false, "new", null), false)).toBe("failed");
  });

  it("says gone when the order was cancelled", () => {
    expect(payPhase(order(false, "cancelled", "cancelled"), false)).toBe("gone");
  });
});
