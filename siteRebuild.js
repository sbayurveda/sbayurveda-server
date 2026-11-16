// Rebuilds the public site on demand, from the admin panel.
//
// The Google Merchant Center feed and the prices baked into the prerendered
// product pages are produced by `npm run build` in the frontend repository.
// That used to run only when somebody pushed code, so a price changed in
// WooCommerce sat in the feed at its old value until the next unrelated
// deploy. There is now a nightly rebuild, but after a deliberate price change
// nobody wants to wait until 03:00 — hence this, which asks GitHub Actions to
// run the same workflow now.
//
// It does not talk to Merchant Center. Google fetches the feed on its own
// schedule (05:00 IST) and there is no public API to make it fetch sooner
// without OAuth credentials this account does not have. So the honest promise
// to the shop owner is "the feed is up to date within a few minutes, Google
// reads it at 5am" — with the Update button in Merchant Center if they want
// it sooner.

const GITHUB_API = "https://api.github.com";

export const config = () => ({
  token: process.env.GITHUB_TOKEN || "",
  repo: process.env.GITHUB_REPO || "sbayurveda/sbayurveda-frontend",
  workflow: process.env.GITHUB_WORKFLOW || "deploy.yml",
  ref: process.env.GITHUB_BRANCH || "main",
  // A rebuild takes about three minutes and holds a deploy slot. Without a
  // floor, an impatient click every ten seconds queues a dozen of them.
  cooldownMs: Number(process.env.REBUILD_COOLDOWN_MS || 3 * 60 * 1000),
});

/** Milliseconds still to wait, or 0 when a rebuild may start. */
export function cooldownRemaining(lastDispatchedAt, now, cooldownMs) {
  if (!lastDispatchedAt) return 0;
  const elapsed = now - lastDispatchedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
  return Math.max(0, cooldownMs - elapsed);
}

/**
 * One workflow run, reduced to what the admin page shows.
 *
 * GitHub reports `status` separately from `conclusion`: a finished run is
 * status "completed" plus a conclusion of success, failure, cancelled and so
 * on. Collapsing the two into one word keeps the UI from having to know that.
 */
export function describeRun(raw) {
  if (!raw) return null;
  const done = raw.status === "completed";
  return {
    id: raw.id,
    state: done ? (raw.conclusion === "success" ? "succeeded" : "failed") : "running",
    conclusion: raw.conclusion || null,
    startedAt: raw.created_at || null,
    finishedAt: done ? raw.updated_at || null : null,
    // "schedule" is the nightly run, "workflow_dispatch" is this button, and
    // "push" is a code deploy. Worth showing: it explains an unexpected run.
    trigger: raw.event || null,
    url: raw.html_url || null,
  };
}

/** A sentence for the admin page, so the UI holds no copy of this logic. */
export function statusMessage({ run, cooldownMsRemaining = 0, configured = true }) {
  if (!configured) return "Not set up yet — the server needs a GitHub token.";
  if (run?.state === "running") return "Rebuilding the site and the Google feed…";
  if (run?.state === "failed") return "The last rebuild failed. Open it on GitHub to see why.";
  if (cooldownMsRemaining > 0) {
    const secs = Math.ceil(cooldownMsRemaining / 1000);
    const mins = Math.floor(secs / 60);
    const rest = secs % 60;
    const left = mins > 0 ? `${mins}m ${rest}s` : `${secs}s`;
    return `Just rebuilt. You can run it again in ${left}.`;
  }
  if (run?.state === "succeeded") return "The feed is up to date with your current prices.";
  return "Rebuild the site to push your latest prices into the Google feed.";
}

function headers(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    // GitHub asks automated clients to identify themselves. The repository
    // name, never the shop owner's details.
    "User-Agent": "sbayurveda-admin",
  };
}

/** Asks GitHub to run the deploy workflow. Resolves when it is queued. */
export async function dispatchRebuild({ fetchImpl = fetch } = {}) {
  const { token, repo, workflow, ref } = config();
  if (!token) throw Object.assign(new Error("No GitHub token configured."), { code: "unconfigured" });

  const res = await fetchImpl(
    `${GITHUB_API}/repos/${repo}/actions/workflows/${workflow}/dispatches`,
    { method: "POST", headers: headers(token), body: JSON.stringify({ ref }) },
  );
  // 204 No Content is success here; anything else carries a reason.
  if (res.status === 204) return { queued: true, ref };

  const body = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(
      new Error("GitHub refused the token. It needs Actions: write on the frontend repository."),
      { code: "forbidden" },
    );
  }
  if (res.status === 404) {
    throw Object.assign(
      new Error(`GitHub could not find ${repo} or its ${workflow} workflow.`),
      { code: "not_found" },
    );
  }
  throw new Error(`GitHub returned ${res.status}: ${body.slice(0, 200)}`);
}

/** The most recent run of the deploy workflow, whatever triggered it. */
export async function latestRun({ fetchImpl = fetch } = {}) {
  const { token, repo, workflow } = config();
  if (!token) return null;

  const res = await fetchImpl(
    `${GITHUB_API}/repos/${repo}/actions/workflows/${workflow}/runs?per_page=1`,
    { headers: headers(token) },
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return describeRun(data?.workflow_runs?.[0]);
}
