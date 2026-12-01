// Copyright The Linux Foundation and each contributor to LFX.
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import agent from "../dist/review-operations.compiled.js";

const started = "2026-11-30T12:00:00Z";
const notice = `<!-- lfx-review-agent:session review=1 started=${started} -->\nReviewing.`;
const body = "<!-- lfx-review-agent:review --> <!-- lfx-review-agent:review-of review=1 -->\nFinding";
const user = { login: "lfx-one" };
function sandbox() {
  const comments = [], reviews = [], labels = new Set();
  const pr = { state: "open", head: {sha:"old"}, base:{sha:"base"} };
  const paged = rows => async ({page, per_page}) => rows.slice((page - 1) * per_page, page * per_page);
  const tools = {
    lfx_one_github_pulls_get: async () => pr, lfx_one_github_issues_list_comments: paged(comments), lfx_one_github_pulls_list_reviews: paged(reviews),
    lfx_one_github_issues_create_comment: async ({body}) => { const row={id:comments.length+1, user, body}; comments.push(row); return row; },
    lfx_one_github_issues_update_comment: async ({comment_id,body}) => { comments.find(c=>c.id===comment_id).body=body; },
    lfx_one_github_issues_add_labels: async () => labels.add("pending"), lfx_one_github_issues_remove_label: async () => labels.delete("pending"),
    lfx_one_github_pulls_create_review: async (r) => { const row={...r,user,id:reviews.length+1}; reviews.push(row);return row; },
  };
  async function call(action,args={}) {
    const input={repo:"example",pull_number:5,review_number:1,started,comment_id:1,review_count:0,action,...args};
    const task={tools,env:{REVIEWER_LOGIN:user.login}};
    let machine=agent.getStateMachine();
    let result=machine.step({type:"start",input:[agent.inputSchema.parse(input),task]});
    while(result.type==="await"){
      let next;
      try {next={type:"resolve",value:await result.promise};}
      catch(error){next={type:"reject",value:error};}
      const state=JSON.parse(JSON.stringify(machine.get(),(_,v)=>v===task?{$task:true}:v),(_,v)=>v?.$task?task:v);
      machine=agent.getStateMachine();machine.set(state);result=machine.step(next);
    }
    if(result.type==="throw")throw result.error ?? result.value;
    assert.equal(result.type,"return");
    return JSON.parse(result.value.text);
  }
  return {pr,tools,comments,reviews,labels,call};
}
test("a push invalidates the check; findings can still publish on the reviewed commit", async()=>{
  for(const event of ["COMMENT","REQUEST_CHANGES"]) {
    const {pr,call,reviews,labels}=sandbox();
    await call("claim",{notice});
    const original=await call("check");
    pr.head={sha:"new"};
    const review={event,body:body+"\nNew commits were pushed while this review ran; this review covers old only.",commit_id:"old",
      comments:[{path:"a",line:2,body:"Keep this finding"}]};
    const fresh=await call("submit",{checked:original.checked,review});
    assert.equal(fresh.status,"checked");assert.equal(reviews.length,0);
    await assert.rejects(call("submit",{checked:fresh.checked,review:{...review,event:"APPROVE"}}));
    assert.equal((await call("submit",{checked:fresh.checked,review})).status,"submitted");
    assert.deepEqual(reviews[0].comments,review.comments);
    await call("finish",{recap:"The finding still applies to old."});
    assert.equal(labels.has("pending"),true);
  }
});
test("exclusion and size revocations can run before claiming without posting a notice",async()=>{
  for(const marker of ["excluded rule=vendor","too-large"]) {
    const {call,comments,reviews}=sandbox();
    const review={commit_id:"old",event:"REQUEST_CHANGES",body:`<!-- lfx-review-agent:${marker} -->\nPrior approval revoked.`};
    await assert.rejects(call("revoke",{review:{...review,event:"APPROVE"}}));
    await call("revoke",{review});
    assert.equal(comments.length,0);assert.equal(reviews.length,1);
  }
});
test("lost response recovers the existing review; failed write can be retried after fresh checks",async()=>{
  for(const accepted of [true,false]) {
    const {tools,call,reviews}=sandbox();
    await call("claim",{notice});
    const args={checked:(await call("check")).checked,review:{event:"REQUEST_CHANGES",commit_id:"old",body}};
    const send=tools.lfx_one_github_pulls_create_review;
    tools.lfx_one_github_pulls_create_review=async(r)=>{if(accepted) await send(r);throw Error("HTTP 502")};
    await assert.rejects(call("submit",args),/502/);
    tools.lfx_one_github_pulls_create_review=send;
    const check=await call("check");
    const result=await call("submit",{...args,checked:check.checked});
    assert.equal(result.status,accepted?"already_submitted":"submitted");
    assert.equal(reviews.length,1);
  }
});
test("later exclusion prevents a write and concurrent claims edit only the losing notice",async()=>{
  const {call,comments,reviews}=sandbox();
  const claims=await Promise.all([call("claim",{notice}),call("claim",{notice})]);
  assert.deepEqual(claims.map(x=>x.status),["owner","superseded"]);
  assert.match(comments[1].body,/superseded/);
  const args={review:{body,commit_id:"old",event:"APPROVE"},checked:(await call("check")).checked};
  comments.push({id:3,user,body:"<!-- lfx-review-agent:excluded rule=vendor -->"});
  const change=await call("submit",args);
  assert.equal(change.excluded,true);
  await assert.rejects(call("submit",{...args,checked:change.checked}));
  assert.equal(reviews.length,0);
});

test("finish posts the recap and retains pending when HEAD is unavailable", async()=>{
  const {call,tools,comments,labels}=sandbox();
  await call("claim",{notice});
  const {checked}=await call("check");
  await call("submit",{checked,review:{commit_id:"old",event:"COMMENT",body}});
  tools.lfx_one_github_pulls_get=async()=>{throw Error("unavailable")};
  const result=await call("finish",{recap:"author recap"});
  assert.equal(comments[0].body,notice+"\n\n---\n\n<!-- lfx-review-agent:summary -->\nauthor recap");
  assert.equal(labels.has("pending"),true);assert.equal(result.warnings.length,1);
});

test("correct a misrecorded verdict once and link the corrected review", async () => {
  const {call, reviews, pr, tools} = sandbox();
  await call("claim", {notice});
  const review = {event:"REQUEST_CHANGES", body, commit_id:"old"};
  reviews.push({id:17, state:"COMMENTED", body, commit_id:"old", user});
  tools.lfx_one_github_pulls_create_review = async payload => {
    assert.deepEqual(payload.comments ?? [], []);
    const row = {...payload, id:18, state:"CHANGES_REQUESTED", user, html_url:"/reviews/18"};
    reviews.push(row);
    throw Error("502 after GitHub accepted the correction");
  };
  const args = {corrects_id:17, review};
  const {checked} = await call("correct", args);
  pr.head = {sha:"new"};
  const fresh = await call("correct", {...args, checked});
  assert.equal(fresh.status, "checked");
  await assert.rejects(call("correct", {...args, review:{...review,event:"APPROVE"}, checked:fresh.checked}), /New commits/);
  await assert.rejects(call("correct", {...args, checked:fresh.checked}), /502/);
  assert.equal((await call("correct", args)).review.id, 18);
  tools.lfx_one_github_issues_remove_label = async () => {throw Error("HTTP 404")};
  const finished = await call("finish", {recap:"Changes requested."});
  assert.equal(finished.review_url, "/reviews/18");
  assert.deepEqual(finished.warnings, []);
  assert.equal(reviews.length, 2);
});

test("claim and recovery use later pages of comments and reviews", async () => {
  const {call, comments, reviews} = sandbox();
  for (let id=1; id<=100; id++) comments.push({id, user, body:"Earlier comment"});
  comments.push({id:101, user, body:notice});
  assert.equal((await call("claim", {notice})).status, "superseded");
  for (let id=1; id<=20; id++) reviews.push({id, user, body:"Earlier review"});
  reviews.push({id:21, user, body, commit_id:"old", state:"APPROVED"});
  const recovered = await call("check", {comment_id:101, review_count:12});
  assert.equal(recovered.review.id, 21);
});

test("claim stops on an unexpected identity or when the reread and recovery label both fail", async () => {
  const {call, tools, labels} = sandbox();
  const post = tools.lfx_one_github_issues_create_comment;
  tools.lfx_one_github_issues_create_comment = async () => ({user:{login:"other"}});
  await assert.rejects(call("claim", {notice}), /author/);
  assert.equal(labels.size, 0);
  tools.lfx_one_github_issues_create_comment = post;
  tools.lfx_one_github_issues_list_comments = async () => {throw Error("unavailable")};
  tools.lfx_one_github_issues_add_labels = async () => {throw Error("unavailable")};
  await assert.rejects(call("claim", {notice}), /both failed/);
});
