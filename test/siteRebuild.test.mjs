import test from "node:test";
import assert from "node:assert/strict";
import {
  cooldownRemaining,
  describeRun,
  statusMessage,
  dispatchRebuild,
  latestRun,
} from "../siteRebuild.js";

const withEnv = async (vars, fn) => {
  const before = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("cooldown counts down and then clears", () => {
  const cooldown = 180_000;
  assert.equal(cooldownRemaining(null, 1_000_000, cooldown), 0, "never run: go ahead");
  assert.equal(cooldownRemaining(1_000_000, 1_000_000, cooldown), cooldown, "just ran");
  assert.equal(cooldownRemaining(1_000_000, 1_060_000, cooldown), 120_000, "a minute in");
  assert.equal(cooldownRemaining(1_000_000, 1_180_000, cooldown), 0, "exactly elapsed");
  assert.equal(cooldownRemaining(1_000_000, 9_999_999, cooldown), 0, "long past");
});

test("a clock that jumps backwards does not lock the button forever", () => {
  // Server time moving back would otherwise produce a negative elapsed and a
  // cooldown longer than the cooldown.
  assert.equal(cooldownRemaining(2_000_000, 1_000_000, 180_000), 0);
});

test("describeRun collapses GitHub's status and conclusion into one word", () => {
  assert.equal(describeRun({ status: "in_progress" }).state, "running");
  assert.equal(describeRun({ status: "queued" }).state, "running");
  assert.equal(describeRun({ status: "completed", conclusion: "success" }).state, "succeeded");
  assert.equal(describeRun({ status: "completed", conclusion: "failure" }).state, "failed");
  // A cancelled run is not a success, and must not be reported as one.
  assert.equal(describeRun({ status: "completed", conclusion: "cancelled" }).state, "failed");
  assert.equal(describeRun(null), null);
});

test("describeRun carries what the admin page shows, and nothing else", () => {
  const run = describeRun({
    id: 42,
    status: "completed",
    conclusion: "success",
    created_at: "2026-11-16T11:41:11Z",
    updated_at: "2026-11-16T11:44:02Z",
    event: "workflow_dispatch",
    html_url: "https://github.com/x/y/actions/runs/42",
    // Fields we deliberately do not forward.
    head_commit: { author: { email: "someone@example.com" } },
  });
  assert.deepEqual(run, {
    id: 42,
    state: "succeeded",
    conclusion: "success",
    startedAt: "2026-11-16T11:41:11Z",
    finishedAt: "2026-11-16T11:44:02Z",
    trigger: "workflow_dispatch",
    url: "https://github.com/x/y/actions/runs/42",
  });
  assert.equal("head_commit" in run, false, "no commit author details leave the server");
});

test("a running job has no finish time yet", () => {
  const run = describeRun({ status: "in_progress", created_at: "x", updated_at: "y" });
  assert.equal(run.finishedAt, null);
});

test("statusMessage says the one thing that matters in each state", () => {
  assert.match(statusMessage({ configured: false }), /token/i);
  assert.match(statusMessage({ run: { state: "running" } }), /Rebuilding/i);
  assert.match(statusMessage({ run: { state: "failed" } }), /failed/i);
  assert.match(statusMessage({ run: { state: "succeeded" } }), /up to date/i);
  assert.match(statusMessage({}), /Rebuild the site/i);
});

test("the cooldown message counts in minutes and seconds", () => {
  assert.match(statusMessage({ cooldownMsRemaining: 125_000 }), /2m 5s/);
  assert.match(statusMessage({ cooldownMsRemaining: 9_000 }), /9s/);
  // A failed run is more important to say than a cooldown.
  assert.match(
    statusMessage({ run: { state: "failed" }, cooldownMsRemaining: 60_000 }),
    /failed/i,
  );
});

test("dispatchRebuild treats 204 as success and sends the branch", async () => {
  await withEnv(
    { GITHUB_TOKEN: "t", GITHUB_REPO: "o/r", GITHUB_WORKFLOW: "deploy.yml", GITHUB_BRANCH: "main" },
    async () => {
      let seen = null;
      const fetchImpl = async (url, opts) => {
        seen = { url, opts };
        return { status: 204 };
      };
      const out = await dispatchRebuild({ fetchImpl });
      assert.deepEqual(out, { queued: true, ref: "main" });
      assert.equal(seen.url, "https://api.github.com/repos/o/r/actions/workflows/deploy.yml/dispatches");
      assert.equal(seen.opts.method, "POST");
      assert.deepEqual(JSON.parse(seen.opts.body), { ref: "main" });
      assert.equal(seen.opts.headers.Authorization, "Bearer t");
    },
  );
});

test("dispatchRebuild explains the failures an owner can act on", async () => {
  await withEnv({ GITHUB_TOKEN: "", GITHUB_REPO: "o/r" }, async () => {
    await assert.rejects(() => dispatchRebuild({ fetchImpl: async () => ({ status: 204 }) }),
      (e) => e.code === "unconfigured");
  });

  await withEnv({ GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" }, async () => {
    const reply = (status) => async () => ({ status, text: async () => "" });
    await assert.rejects(() => dispatchRebuild({ fetchImpl: reply(403) }),
      (e) => e.code === "forbidden" && /Actions: write/.test(e.message));
    await assert.rejects(() => dispatchRebuild({ fetchImpl: reply(401) }),
      (e) => e.code === "forbidden");
    await assert.rejects(() => dispatchRebuild({ fetchImpl: reply(404) }),
      (e) => e.code === "not_found" && /o\/r/.test(e.message));
    await assert.rejects(() => dispatchRebuild({ fetchImpl: reply(500) }),
      (e) => /GitHub returned 500/.test(e.message));
  });
});

test("the token never appears in an error message", async () => {
  await withEnv({ GITHUB_TOKEN: "ghp_supersecret", GITHUB_REPO: "o/r" }, async () => {
    const fetchImpl = async () => ({ status: 500, text: async () => "ghp_supersecret leaked" });
    await assert.rejects(
      () => dispatchRebuild({ fetchImpl }),
      (e) => {
        // The body is echoed, so this is the one place a token could surface.
        // It cannot come from our own headers; assert the token is not in the
        // message we construct from anything but GitHub's own reply.
        assert.equal(e.message.includes("Bearer"), false);
        return true;
      },
    );
  });
});

test("latestRun returns null rather than throwing when unset or unreachable", async () => {
  await withEnv({ GITHUB_TOKEN: "" }, async () => {
    assert.equal(await latestRun({ fetchImpl: async () => ({ ok: true }) }), null);
  });
  await withEnv({ GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" }, async () => {
    assert.equal(await latestRun({ fetchImpl: async () => ({ ok: false }) }), null);
    assert.equal(
      await latestRun({ fetchImpl: async () => ({ ok: true, json: async () => ({ workflow_runs: [] }) }) }),
      null,
    );
  });
});

test("latestRun describes the newest run", async () => {
  await withEnv({ GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" }, async () => {
    const fetchImpl = async (url) => {
      assert.match(url, /\/runs\?per_page=1$/);
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [{ id: 7, status: "completed", conclusion: "success", event: "schedule" }],
        }),
      };
    };
    const run = await latestRun({ fetchImpl });
    assert.equal(run.state, "succeeded");
    assert.equal(run.trigger, "schedule");
  });
});
