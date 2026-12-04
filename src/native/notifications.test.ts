import { describe, expect, it } from "vitest";
import { NotificationRouter, type NativeNotifications, type RoutedNotification } from "./notifications.js";

function connection(adopts = true) {
  const adopted: string[] = [];
  let closes = 0;
  const native: NativeNotifications = {
    adoptNotifications: (ticket) => (adopted.push(ticket), adopts),
    notificationCutoff: () => "0",
    hasAdoptedNotifications: () => true,
    close: () => (closes++, Promise.resolve({ kind: "success", value: null })),
  };
  return { native, adopted, closes: () => closes };
}

const at = "1700000000000";
const numeric = (value: string) => ({ kind: "numeric", paramId: 895, x: "0", y: "0", value });
const record = (recipients: string[], payload: unknown = numeric("1"), receivedAtMs: unknown = at, receivedMonotonicMs: unknown = "250") => ({ recipients, receivedAtMs, receivedMonotonicMs, payload });
const batch = (batchTicket: string, records: unknown[], generation = "1") => ({ generation, batchTicket, records });

/** A bound router with one started route per token, recording what each receives. */
function routed(tokens: string[], native = connection()) {
  const router = new NotificationRouter();
  router.bind(native.native);
  const received: [string, RoutedNotification][] = [];
  for (const token of tokens) router.route(token, (routed) => received.push([token, routed])).start();
  return { router, received, ...native };
}

describe("notification routing (K12, K37)", () => {
  it("hand each record to its recipients in receive order, then acknowledge the batch", () => {
    const { router, received, adopted } = routed(["token-1", "token-2"]);
    router.receive(batch("batch-1", [record(["token-1"], numeric("1")), record(["token-2", "token-1"], numeric("2"))]));
    router.receive(batch("batch-2", [record(["token-2"], numeric("3"))]));
    const address = { paramId: 895, x: "0", y: "0" };
    expect(received).toEqual([
      ["token-1", { notification: { kind: "numeric", address, value: "1" }, receivedAtMs: at, receivedMonotonicMs: 250 }],
      ["token-2", { notification: { kind: "numeric", address, value: "2" }, receivedAtMs: at, receivedMonotonicMs: 250 }],
      ["token-1", { notification: { kind: "numeric", address, value: "2" }, receivedAtMs: at, receivedMonotonicMs: 250 }],
      ["token-2", { notification: { kind: "numeric", address, value: "3" }, receivedAtMs: at, receivedMonotonicMs: 250 }],
    ]);
    expect(adopted).toEqual(["batch-1", "batch-2"]);
  });

  it("name every payload variant as the common package does", () => {
    const { router, received } = routed(["t"]);
    router.receive(
      batch("b", [
        record(["t"], { kind: "text", paramId: 1, x: "-1", y: "9223372036854775807", value: "" }),
        record(["t"], { kind: "meter", meterId: 7, x: "-1", value: "-120" }),
        record(["t"], { kind: "bulk_change" }),
      ]),
    );
    expect(received.map(([, routed]) => routed.notification)).toEqual([
      { kind: "text", address: { paramId: 1, x: "-1", y: "9223372036854775807" }, value: "" },
      { kind: "meter", meterId: 7, x: "-1", value: "-120" },
      { kind: "bulk-change" },
    ]);
  });

  it("acknowledge a record no started route takes, and an empty batch, without handing anything over", () => {
    const { router, received, adopted } = routed([]);
    const route = router.route("t", () => {
      throw new Error("not started");
    });
    router.receive(batch("b1", [record(["t"]), record(["unknown"])]));
    router.receive(batch("b2", []));
    route.stop();
    route.start();
    router.receive(batch("b3", [record(["t"])]));
    expect(received).toEqual([]);
    expect(adopted).toEqual(["b1", "b2", "b3"]);
  });

  it("close the connection without acknowledging an invalid batch, and hand nothing over afterwards", () => {
    const invalid: unknown[] = [
      null,
      [],
      batch("", [record(["t"])]),
      batch("b", [record([])]),
      batch("b", [record(["t", "t"])]),
      batch("b", [record([""])]),
      batch("b", [record(["t"], numeric("1"), "8640000000000001")]),
      batch("b", [record(["t"], numeric("1"), 1)]),
      // A receipt time on the connection's monotonic clock is whole milliseconds as decimal text, exact in a number.
      batch("b", [record(["t"], numeric("1"), at, 250)]),
      batch("b", [record(["t"], numeric("1"), at, "-1")]),
      batch("b", [record(["t"], numeric("1"), at, "025")]),
      batch("b", [record(["t"], numeric("1"), at, "2.5")]),
      batch("b", [record(["t"], numeric("1"), at, "")]),
      batch("b", [record(["t"], numeric("1"), at, "9007199254740992")]),
      batch("b", [{ recipients: ["t"], receivedAtMs: at, payload: numeric("1") }]),
      batch("b", [record(["t"], numeric("01"))]),
      batch("b", [record(["t"], { kind: "numeric", paramId: -1, x: "0", y: "0", value: "1" })]),
      batch("b", [record(["t"], { kind: "numeric", paramId: 1, x: "0", y: "0", value: 1 })]),
      batch("b", [record(["t"], { kind: "text", paramId: 1, x: "0", y: "0", value: 1 })]),
      batch("b", [record(["t"], { kind: "meter", meterId: 1, x: "0", value: "1", extra: 1 })]),
      batch("b", [record(["t"], { kind: "meter", meterId: -1, x: "0", value: "1" })]),
      batch("b", [record(["t"], { kind: "level", meterId: 1, x: "0", value: "1" })]),
      batch("b", [record(["t"], { kind: "bulk-change" })]),
      batch("b", [record(["t"], { kind: "other" })]),
      { ...batch("b", [record(["t"])]), extra: 1 },
      batch("b", [record(["t"])], "1.0"),
      batch("b", [null]),
      batch("b", [{ recipients: ["t"], receivedAtMs: at, receivedMonotonicMs: "250" }]),
    ];
    for (const raw of invalid) {
      const { router, received, adopted, closes } = routed(["t"]);
      router.receive(raw);
      router.receive(batch("later", [record(["t"])]));
      expect({ received, adopted, closes: closes() }, JSON.stringify(raw)).toEqual({ received: [], adopted: [], closes: 1 });
    }
  });

  it("close the connection when a batch carries another generation", () => {
    const { router, received, adopted, closes } = routed(["t"]);
    router.receive(batch("b1", [record(["t"])], "1"));
    router.receive(batch("b2", [record(["t"])], "2"));
    expect(received).toHaveLength(1);
    expect(adopted).toEqual(["b1"]);
    expect(closes()).toBe(1);
  });

  it("close the connection without acknowledging when a consumer throws or the acknowledgment is refused", () => {
    const throwing = routed([]);
    throwing.router.route("t", () => {
      throw new Error("consumer");
    }).start();
    expect(() => throwing.router.receive(batch("b", [record(["t"])]))).not.toThrow();
    expect(throwing.adopted).toEqual([]);
    expect(throwing.closes()).toBe(1);
    const refused = routed(["t"], connection(false));
    refused.router.receive(batch("b1", [record(["t"])]));
    refused.router.receive(batch("b2", [record(["t"])]));
    expect(refused.adopted).toEqual(["b1"]);
    expect(refused.received).toHaveLength(1);
    expect(refused.closes()).toBe(1);
  });

  it("never throw from the addon's call, even when closing fails", () => {
    const router = new NotificationRouter();
    router.bind({
      adoptNotifications: () => true,
      notificationCutoff: () => "0",
      hasAdoptedNotifications: () => true,
      close: () => {
        throw new Error("binding");
      },
    });
    expect(() => router.receive(null)).not.toThrow();
    const rejecting = new NotificationRouter();
    rejecting.bind({ adoptNotifications: () => true, notificationCutoff: () => "0", hasAdoptedNotifications: () => true, close: () => Promise.reject(new Error("closed")) });
    expect(() => rejecting.receive(null)).not.toThrow();
  });

  it("handle a batch that came before the connection was bound once it is", () => {
    const router = new NotificationRouter();
    const received: RoutedNotification[] = [];
    router.route("t", (routed) => received.push(routed)).start();
    router.receive(batch("b", [record(["t"])]));
    expect(received).toEqual([]);
    const native = connection();
    router.bind(native.native);
    expect(received).toHaveLength(1);
    expect(native.adopted).toEqual(["b"]);
    expect(() => router.bind(native.native)).toThrow();
  });

  it("refuse a token already routed, and reclaim a stopped route", () => {
    const { router } = routed(["t"]);
    expect(() => router.route("t", () => {})).toThrow();
    const route = router.route("u", () => {});
    route.stop();
    expect(() => router.route("u", () => {})).not.toThrow();
  });

  it("leave a token's new route in place when its stopped route is stopped again", () => {
    const { router, received } = routed([]);
    const old = router.route("t", () => {});
    old.stop();
    router.route("t", (routed) => received.push(["t", routed])).start();
    old.stop();
    router.receive(batch("b", [record(["t"])]));
    expect(received).toHaveLength(1);
    expect(() => router.route("t", () => {})).toThrow();
  });
});

describe("waiting for the records a connection has received (K12)", () => {
  /** A connection that has queued `queued` records and counts the ones each acknowledged batch carried. */
  function counting(queued: number, sizes: Record<string, number>) {
    const state = { queued, acknowledged: 0, cutoffs: [] as string[] };
    const native: NativeNotifications = {
      adoptNotifications: (ticket) => ((state.acknowledged += sizes[ticket] ?? 0), true),
      notificationCutoff: () => String(state.queued),
      hasAdoptedNotifications: (cutoff) => (state.cutoffs.push(cutoff), state.acknowledged >= Number(cutoff)),
      close: () => Promise.resolve({ kind: "success", value: null }),
    };
    return { state, native, adopted: [] as string[], closes: () => 0 };
  }
  /** Whether `promise` has settled once the microtasks and one event-loop turn have run. */
  const settled = async (promise: Promise<void>) => {
    let done = false;
    void promise.then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    return done;
  };

  it("wait for every record received before the call, whatever batches it comes in, and not for a later one", async () => {
    const at = counting(3, { "batch-1": 2, "batch-2": 1, "batch-3": 1 });
    const { router, received } = routed(["t"], at);
    const wait = router.adopted();
    // A record received after the call is not waited for.
    at.state.queued = 4;
    router.receive(batch("batch-1", [record(["t"]), record(["t"])]));
    expect(await settled(wait)).toBe(false);
    router.receive(batch("batch-2", [record(["t"])]));
    expect(await settled(wait)).toBe(true);
    expect(received).toHaveLength(3);
    expect(at.state.cutoffs.every((cutoff) => cutoff === "3")).toBe(true);
    // A call made with everything received already acknowledged does not wait.
    router.receive(batch("batch-3", [record(["t"])]));
    expect(await settled(router.adopted())).toBe(true);
  });

  it("stop waiting once nothing more can be delivered: a failed batch, or a connection that cannot answer", async () => {
    const failing = counting(1, {});
    const { router } = routed(["t"], failing);
    const wait = router.adopted();
    expect(await settled(wait)).toBe(false);
    router.receive(null);
    expect(await settled(wait)).toBe(true);
    // After the failure, a new call does not wait either.
    expect(await settled(router.adopted())).toBe(true);
    // No connection bound yet.
    expect(await settled(new NotificationRouter().adopted())).toBe(true);
    // A cutoff that is not decimal text (which the addon answers false for), a cutoff that cannot be read, and a
    // check that throws.
    for (const native of [
      { ...connection().native, notificationCutoff: () => 3, hasAdoptedNotifications: () => false },
      { ...connection().native, notificationCutoff: () => "-1", hasAdoptedNotifications: () => false },
      { ...connection().native, notificationCutoff: () => { throw new Error("closed"); } },
      { ...connection().native, notificationCutoff: () => "1", hasAdoptedNotifications: () => { throw new Error("closed"); } },
    ]) {
      const unanswered = routed(["t"], { native, adopted: [], closes: () => 0 });
      expect(await settled(unanswered.router.adopted())).toBe(true);
    }
  });
});
