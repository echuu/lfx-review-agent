// Copyright The Linux Foundation and each contributor to LFX.
// SPDX-License-Identifier: MIT
"use agent";
import { agent, guildServiceTool, type Task } from "@guildai/agents-sdk";
import { endpoints, LfxOneGithubTools as github } from "@guildai-services/linux-foundation~lfx-one-github";
import { z } from "zod";
import { commentClass, markerText } from "./preflight.js";
import { commentMetadata, prMetadata, reviewMetadata } from "./metadata.js";

const inline = z.object({ path: z.string(), body: z.string() }).passthrough();
const review = z.object({
  event: z.enum(["APPROVE", "COMMENT", "REQUEST_CHANGES"]),
  body: z.string(), commit_id: z.string(), comments: z.array(inline).optional(),
});
const number = z.number().int().positive();
const inputSchema = z.object({
  action: z.enum(["claim", "check", "submit", "correct", "revoke", "finish"]).describe(
    "For check, submit, correct and finish include review_number, started, winning comment_id and the Step 2 review_count.",
  ),
  repo: z.string().regex(/^[a-zA-Z0-9._-]+$/), pull_number: number,
  review_number: number.optional(), started: z.string().datetime().optional(),
  notice: z.string().optional(), comment_id: number.optional(),
  review_count: z.number().int().nonnegative().optional(),
  corrects_id: number.optional(), checked: z.string().optional(), review: review.optional(), recap: z.string().optional(),
});
function endpoint<I,O>(name: string, inputSchema: z.ZodType<I>, outputSchema: z.ZodType<O>) {
  return guildServiceTool("lfx-one-github", { owner: "linux-foundation", versionNumber: "1.0.9",
    description: endpoints[name].description, inputSchema, outputSchema,
    endpoint: { ...endpoints[name], parameterSchema: inputSchema, responseSchema: outputSchema } });
}
const create = "lfx_one_github_pulls_create_review";
const tools = {
  lfx_one_github_pulls_get: endpoint("lfx_one_github_pulls_get", github.lfx_one_github_pulls_get.inputSchema, prMetadata),
  lfx_one_github_issues_list_comments: endpoint("lfx_one_github_issues_list_comments", github.lfx_one_github_issues_list_comments.inputSchema, commentMetadata.array()),
  lfx_one_github_pulls_list_reviews: endpoint("lfx_one_github_pulls_list_reviews", github.lfx_one_github_pulls_list_reviews.inputSchema, reviewMetadata.array()),
  lfx_one_github_issues_create_comment: endpoint("lfx_one_github_issues_create_comment", github.lfx_one_github_issues_create_comment.inputSchema, commentMetadata.partial()),
  lfx_one_github_issues_update_comment: endpoint("lfx_one_github_issues_update_comment", github.lfx_one_github_issues_update_comment.inputSchema, commentMetadata.partial()),
  lfx_one_github_pulls_create_review: endpoint(create, review.extend({ owner: z.string(), repo: z.string(), pull_number: number }), reviewMetadata),
  lfx_one_github_issues_add_labels: github.lfx_one_github_issues_add_labels, lfx_one_github_issues_remove_label: github.lfx_one_github_issues_remove_label,
};
type OpsTask = Task<typeof tools>;
async function readComments(task: OpsTask, issue: {owner: string; repo: string; issue_number: number}) {
  const rows: z.infer<typeof commentMetadata>[] = [];
  for (let page = 1;; page++) {
    const batch = await task.tools.lfx_one_github_issues_list_comments({ ...issue, page, per_page: 100 });
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}
async function operate(input: z.infer<typeof inputSchema>, task: OpsTask) {
  const login = task.env.REVIEWER_LOGIN;
  if (!login) throw Error("REVIEWER_LOGIN is required");
  const { action, repo, pull_number, review: payload } = input;
  const target = { owner: "linuxfoundation", repo };
  const pr = { ...target, pull_number };
  const issue = { ...target, issue_number: pull_number };
  const warnings: string[] = [];
  const label = "lfx-review-agent-pending";
  if (action === "revoke") {
    if (!payload || payload.event !== "REQUEST_CHANGES" || payload.comments?.length ||
        !/^<!-- lfx-review-agent:(too-large|excluded rule=[^<>\s]+) -->\n/.test(payload.body))
      throw Error("Expected an exclusion or size revocation");
    const current = await task.tools.lfx_one_github_pulls_get(pr);
    if (current.state !== "open" || current.head.sha !== payload.commit_id) throw Error("PR changed; recheck the approval guard");
    return await task.tools.lfx_one_github_pulls_create_review({ ...pr, ...payload });
  }
  if (!input.review_number || !input.started) throw Error("Missing session marker");
  const prefix = `<!-- lfx-review-agent:session review=${input.review_number} started=`;
  const marker = prefix + input.started + " -->";
  if (action === "claim") {
    if (input.notice?.split("\n")[0] !== marker) throw Error("Incorrect start notice marker");
    const posted = await task.tools.lfx_one_github_issues_create_comment({ ...issue, body: input.notice });
    if (posted.user?.login !== login) throw Error("Unexpected start notice author");
    let rows;
    try { rows = await readComments(task, issue); } catch (error) {
      try { await task.tools.lfx_one_github_issues_add_labels({ ...issue, labels: [label] }); } catch { throw Error("Ownership check and pending label both failed"); }
      throw error;
    }
    const matching = rows.filter(c => c.user?.login === login && markerText(c.body).includes(prefix));
    const same = matching.filter(c => markerText(c.body).split("\n")[0] === marker);
    const id = posted.id ?? (same.length === 1 ? same[0].id : undefined);
    if (!id) throw Error("Cannot identify the posted start notice");
    if (matching.some(c => c.id < id)) {
      await task.tools.lfx_one_github_issues_update_comment({ ...target, comment_id: id, body: `<!-- lfx-review-agent:superseded review=${input.review_number} -->\nA concurrent review is already running.` });
      return { status: "superseded" };
    }
    try { await task.tools.lfx_one_github_issues_add_labels({ ...issue, labels: [label] }); } catch { warnings.push("Pending label could not be added"); }
    return { status: "owner", next: "Run Step 4 before checking submission. List the rule-file locations at base_sha, read applicable rules, reconcile review comments, and check changed user-facing behavior for a documentation reminder.", comment_id: id, url: posted.html_url ?? same.find(c => c.id === id)?.html_url, warnings };
  }
  if (input.review_count === undefined) throw Error("Provide the Step 2 review count");
  const rows = await readComments(task, issue);
  const own = rows.filter(c => c.user?.login === login);
  const starts = own.filter(c => markerText(c.body).includes(prefix)).sort((a,b) => a.id-b.id);
  const notice = starts[0];
  if (!notice || notice.id !== input.comment_id || markerText(notice.body).split("\n")[0] !== marker)
    throw Error("This run does not own the review notice");
  const tail: z.infer<typeof reviewMetadata>[] = [];
  for (let page = Math.floor(input.review_count / 10) + 1;; page++) {
    const batch = await task.tools.lfx_one_github_pulls_list_reviews({ ...pr, page, per_page: 10 });
    tail.push(...batch);
    if (batch.length < 10) break;
  }
  const mine = tail.filter(r => r.user?.login === login);
  const reviewMarker = `<!-- lfx-review-agent:review-of review=${input.review_number} -->`;
  const matching = mine.filter(r => markerText(r.body).split("\n")[0].includes(reviewMarker));
  const submitted = matching.at(-1);
  if (action === "finish") {
    if (!submitted?.commit_id || !input.recap?.trim()) throw Error("Missing submitted review or recap");
    const original = notice.body!.split("\n\n---\n\n<!-- lfx-review-agent:summary -->")[0];
    await task.tools.lfx_one_github_issues_update_comment({ ...target, comment_id: notice.id,
      body: original + "\n\n---\n\n<!-- lfx-review-agent:summary -->\n" + input.recap });
    try { await task.tools.lfx_one_github_issues_remove_label({ ...issue, name: label }); }
    catch (error) { if (!/\b404\b/.test(String(error))) warnings.push("Pending label removal failed"); }
    let needsReview = true;
    try { needsReview = (await task.tools.lfx_one_github_pulls_get(pr)).head.sha !== submitted.commit_id; }
    catch { warnings.push("Could not check the latest commit"); }
    if (needsReview) {
      try { await task.tools.lfx_one_github_issues_add_labels({ ...issue, labels: [label] }); }
      catch { warnings.push("Could not restore pending label"); }
    }
    return { needsReview, warnings, comment_url: notice.html_url, review_url: submitted.html_url };
  }
  if (action === "correct") {
    const original = matching[0];
    if (!original || original.id !== input.corrects_id || original.state !== "COMMENTED" ||
        !payload || payload.event === "COMMENT" || payload.commit_id !== original.commit_id ||
        payload.body !== original.body || payload.comments?.length || payload.body.includes("<!-- lfx-review-agent:approval-withheld -->"))
      throw Error("Correction requires the original commented review and its unchanged body and commit");
    if (matching.length > 1) {
      if (submitted?.state !== (payload.event === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED"))
        throw Error("Correction already attempted; verify the posted verdict");
      return { status: "already_submitted", review: submitted };
    }
  } else if (submitted) return { status: "already_submitted", review: submitted };
  const current = await task.tools.lfx_one_github_pulls_get(pr);
  const excluded = own.some(c => commentClass(c) === "excluded") || mine.some(r =>
    r.submitted_at && Date.parse(r.submitted_at) >= Date.parse(input.started!) && markerText(r.body).includes("<!-- lfx-review-agent:excluded "));
  const checked = JSON.stringify([current.state, current.head.sha, current.base, current.merged, current.additions,
    current.deletions, current.changed_files, current.review_comments, excluded, mine.map(r=>[r.id,r.state])]);
  if (action === "check" || checked !== input.checked)
    return { status: "checked", checked, pr: current, excluded, reviews: tail, comments: rows };
  if (!payload || current.state !== "open" || current.merged || excluded) throw Error("Closed, merged or excluded PR: do not submit");
  if (!payload.body.split("\n")[0].includes(reviewMarker)) throw Error("Missing review-of marker");
  if (current.head.sha !== payload.commit_id && (payload.event === "APPROVE" || payload.body.includes("<!-- lfx-review-agent:approval-withheld -->")))
    throw Error("New commits arrived; apply the moved-head rules before submitting");
  return { status: "submitted", review: await task.tools.lfx_one_github_pulls_create_review({ ...pr, ...payload }) };
}

async function run(input: z.infer<typeof inputSchema>, task: OpsTask) {
  const result = await operate(input, task);
  return { text: JSON.stringify(result) };
}
export default agent({ inputSchema, outputSchema: z.object({text:z.string()}), tools, run });
