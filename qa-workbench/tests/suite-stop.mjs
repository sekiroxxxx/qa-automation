// Targeted stop timing checks. No executor or product is started.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SuiteRunner } from "../dist-electron/main/plugin-host/suite-runner.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";

function scenario(t, overrides = {}) {
  const hostId = randomUUID(),
    runId = randomUUID(),
    taskId = randomUUID();
  const preview = {
    id: randomUUID(),
    pluginId: "sample",
    requestId: randomUUID(),
    chainId: "build",
  };
  const step = { preview, context: {}, source: { entry: "sample" } };
  const run = {
    plan: {
      input: { requestId: runId, suite: { steps: [{}, {}] } },
      steps: [step, step],
    },
    steps: ["first", "second"].map((stepId) => ({ stepId, state: "waiting" })),
    stopRequested: false,
  };
  const host = {
    hostId,
    confirmSuiteSource: async () => {},
    discardSuitePreview: async () => {},
    start: t.mock.fn(overrides.start ?? (async () => ({ id: taskId }))),
    resolveStart: t.mock.fn(
      overrides.resolveStart ?? (async () => assert.fail()),
    ),
    detail: overrides.detail ?? (async () => ({ host: { canControl: false } })),
    stop: t.mock.fn(async (ref, control, owner) => {
      assert.deepEqual(ref, { pluginId: preview.pluginId, taskId });
      assert.deepEqual(control, { hostId, requestId: preview.requestId });
      assert.equal(owner, runner);
      await overrides.stop?.();
    }),
  };
  const runner = new SuiteRunner(host, "unused");
  t.mock.method(runner.records, "save", overrides.save ?? (async () => {}));
  const live = { run };
  runner.live = live;
  live.done = runner.execute(live);
  return {
    host,
    runner,
    run,
    runId,
    taskId,
    preview,
    stop: () => runner.stop(runId, hostId),
    async finished(starts = 1) {
      await live.done;
      assert.equal(host.start.mock.callCount(), starts);
      assert.equal(run.steps[1].state, "not-run");
      assert.equal(run.stopRequested, true);
      assert.equal(run.error, undefined);
      assert.ok(run.finishedAt);
      await assert.rejects(runner.stop(runId, hostId), /无权/);
    },
  };
}

test("a live stop goes directly to the original task while detail is pending", async (t) => {
  const reading = Promise.withResolvers(),
    reply = Promise.withResolvers();
  const s = scenario(t, {
    detail: async () => {
      reading.resolve();
      return reply.promise;
    },
    // A stop waiting on the serial queue must not deadlock admission or persistence.
    stop: async () => {
      await s.runner.queue.run(async () => {});
    },
  });
  await reading.promise;
  await assert.rejects(s.runner.stop(s.runId, randomUUID()), /无权/);
  await assert.rejects(s.runner.stop(randomUUID(), s.host.hostId), /无权/);
  assert.equal(s.run.stopRequested, false);
  await Promise.all([s.stop(), s.stop()]);
  assert.equal(s.host.stop.mock.callCount(), 1);
  reply.resolve({ host: { canControl: false } });
  await s.finished();
});

test("a stop during dispatch publication prevents even the first start", async (t) => {
  const writing = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const s = scenario(t, {
    save: async () => {
      writing.resolve();
      await resume.promise;
    },
  });
  await writing.promise;
  const pending = s.stop();
  resume.resolve();
  await pending;
  await s.finished(0);
  assert.equal(s.run.steps[0].state, "not-run");
  assert.equal(s.host.stop.mock.callCount(), 0);
});

for (const mode of ["accepted", "recovered", "unknown"]) {
  test("stop awaiting original acknowledgement: " + mode, async (t) => {
    const starting = Promise.withResolvers(),
      ack = Promise.withResolvers();
    const s = scenario(t, {
      start: async () => {
        starting.resolve();
        return ack.promise;
      },
      resolveStart: async (ref) => {
        assert.equal(ref.requestId, s.preview.requestId);
        return mode === "recovered"
          ? { status: "accepted", taskId: s.taskId }
          : { status: "unknown", reason: "pending" };
      },
      save: async (run) => {
        if (run.steps[0].taskRef) assert.equal(s.host.stop.mock.callCount(), 1);
      },
    });
    await starting.promise;
    await s.stop();
    assert.equal(s.host.stop.mock.callCount(), 0);
    if (mode === "accepted") ack.resolve({ id: s.taskId });
    else ack.reject(Error("lost receipt"));
    await s.finished();
    assert.equal(
      s.host.resolveStart.mock.callCount(),
      mode === "accepted" ? 0 : 1,
    );
    assert.equal(s.host.stop.mock.callCount(), mode === "unknown" ? 0 : 1);
    if (mode === "unknown") {
      assert.equal(s.run.steps[0].state, "unknown");
      assert.match(s.run.steps[0].reason, /pending/);
    } else {
      assert.equal(s.run.steps[0].taskRef.taskId, s.taskId);
      assert.doesNotMatch(s.run.steps[0].reason ?? "", /停止请求未确认/);
    }
  });
}

test("unconfirmed delivery is reported once and never retried by shutdown", async (t) => {
  const reading = Promise.withResolvers(),
    done = Promise.withResolvers();
  const s = scenario(t, {
    detail: async () => {
      reading.resolve();
      return done.promise;
    },
    stop: async () => {
      throw Error("lost stop");
    },
  });
  await reading.promise;
  await assert.rejects(s.stop(), /停止请求未确认.*lost stop/);
  const shutdown = s.runner.shutdown();
  done.resolve({ host: { canControl: false } });
  await shutdown;
  await s.finished();
  assert.equal(s.host.stop.mock.callCount(), 1);
  assert.match(s.run.steps[0].reason, /lost stop/);
});

for (const mode of ["owned", "replaced", "receipt-only"]) {
  test("real host stop permission and shutdown: " + mode, async (t) => {
    const host = new PluginHost({ dataDirectory: "unused" });
    const runner = host.suites;
    const runId = randomUUID(),
      requestId = randomUUID(),
      taskId = randomUUID();
    const key = "sample:" + taskId;
    const step = {
      preview: {
        id: randomUUID(),
        pluginId: "sample",
        requestId,
        chainId: "x",
      },
      context: {},
      source: { entry: "sample" },
    };
    const run = {
      plan: {
        input: { requestId: runId, suite: { steps: [{}, {}] } },
        steps: [step, step],
      },
      steps: ["first", "second"].map((stepId) => ({
        stepId,
        state: "waiting",
      })),
      stopRequested: false,
    };
    const polling = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const checking = Promise.withResolvers(),
      resume = Promise.withResolvers();
    const stop = t.mock.fn(async () => {});
    host.plugins.set("sample", { stop, shutdown: async () => {} });
    t.mock.method(host, "confirmSuiteSource", async () => {});
    t.mock.method(runner.records, "save", async () => {});
    const start = t.mock.method(host, "start", async () => {
      if (mode === "receipt-only") throw Error("lost");
      host.active.set(key, { request: { requestId, suite: { runId } } });
      host.startedRequests.set(key, requestId);
      return { id: taskId };
    });
    t.mock.method(host, "resolveStart", async () => ({
      status: "accepted",
      taskId,
    }));
    let reads = 0;
    t.mock.method(host, "detail", async () => {
      if (++reads === 1) {
        polling.resolve();
        await finish.promise;
      } else if (reads === 2 && mode !== "receipt-only") {
        checking.resolve();
        await resume.promise;
        return { host: { canControl: true } };
      }
      return { host: { canControl: false } };
    });
    const live = { run };
    runner.live = live;
    live.done = runner.execute(live);
    await polling.promise;
    const delivery = runner.stop(runId, host.hostId);
    if (mode !== "receipt-only") await checking.promise;
    const closing = host.shutdown();
    if (mode === "replaced") host.startedRequests.set(key, randomUUID());
    resume.resolve();
    if (mode === "owned") await delivery;
    else await assert.rejects(delivery, /停止请求未确认/);
    finish.resolve();
    await closing;
    assert.equal(start.mock.callCount(), 1);
    assert.equal(run.steps[1].state, "not-run");
    if (mode === "owned")
      assert.deepEqual(
        stop.mock.calls.map((c) => c.arguments),
        [[taskId]],
      );
    else {
      assert.equal(stop.mock.callCount(), 0);
      assert.match(run.steps[0].reason, /停止请求未确认/);
    }
  });
}
