import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTopic } from "../src/collection.js";
import { persistRunOutcome } from "../src/operations.js";
import { coverageEndForQuery, loadBriefingState, migrateBriefingState, noteFetchedPosts, noteQueryCoverage, noteTopicRun } from "../src/state.js";
import { queryStartTime } from "../src/collectionWindow.js";
import { mergeBriefingStates } from "../scripts/merge-briefing-state.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "briefing-coverage-"));
  const config = {
    x: { bearerToken: "test" }, openai: {}, email: { to: "reader@example.com" },
    briefing: { lookbackHours: 24, timezone: "UTC", saveState: true,
      stateFile: join(dir, "state.json"), runHistoryFile: join(dir, "history.jsonl") },
  };
  return { dir, config, state: migrateBriefingState({}) };
}

function persist(config, state, generatedAt, section) {
  persistRunOutcome({ config, state, generatedAt, sections: [section],
    runHealth: {}, openAiUsage: {}, costs: {}, message: { subject: "Example" }, result: {} });
  return loadBriefingState(config.briefing.stateFile);
}

for (const withX of [false, true]) {
  test(`news outage preserves missed coverage after saving state (X enabled: ${withX})`, async () => {
    const { dir, config, state } = fixture();
    const originalFetch = globalThis.fetch;
    let failing = true;
    globalThis.fetch = async (url) => {
      if (String(url).includes("api.x.com")) return Response.json({ data: [], meta: {} });
      if (failing) return new Response("Unavailable", { status: 400 });
      return new Response(`<rss><channel><item><title>Missed development</title><source>Example</source><link>https://example.com/news/missed</link><pubDate>Sun, 18 Oct 2026 12:00:00 GMT</pubDate></item></channel></rss>`);
    };
    const topic = { id: "news", title: "News", kind: "x-search", maxPosts: 10,
      ...(withX ? { query: "example" } : {}), news: { query: "example" } };
    try {
      noteTopicRun(state, topic.id, "2026-10-18T10:00:00Z");
      const failedAt = new Date("2026-10-18T13:00:00Z");
      const failed = await collectTopic(config, topic, state, failedAt, []);
      const saved = persist(config, state, failedAt, failed);
      assert.equal(saved.topics.news.lastRunAt, "2026-10-18T10:00:00.000Z");
      assert.equal(failed.health.newsCollectionFailed, true);
      failing = false;
      const recovered = await collectTopic(config, topic, saved, new Date("2026-10-18T14:00:00Z"), []);
      assert.match(recovered.newsContext, /Missed development/);
      assert.equal(recovered.health.newsCollectionFailed, false);
    } finally { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const posts of [[], [{ id: "123", text: "Example", public_metrics: {}, author_id: "1" }]]) {
  test(`saved backfill resumes at coverage end, including empty results (${posts.length} posts)`, async () => {
    const { dir, config, state } = fixture();
    const originalFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(new URL(url));
      return Response.json({ data: posts, meta: {} });
    };
    try {
      config.briefing.startTime = "2020-01-01T00:00:00Z";
      config.briefing.endTime = "2020-01-02T00:00:00Z";
      config.briefing.disableSinceId = true;
      const topic = { id: "example", title: "Example", kind: "x-search", query: "example", maxPosts: 10 };
      // A custom display date must not substitute for the actual requested end.
      const displayedAt = new Date("2020-01-03T00:00:00Z");
      const section = await collectTopic(config, topic, state, displayedAt, []);
      const saved = persist(config, state, displayedAt, section);
      delete config.briefing.startTime;
      delete config.briefing.endTime;
      await collectTopic(config, topic, saved, new Date(Date.now() + 60_000), []);
      assert.equal(urls[1].searchParams.get("start_time"), "2020-01-02T00:00:00.000Z");
    } finally { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }); }
  });
}

test("concurrent state merges retain the latest coverage end independently of write time", () => {
  const recent = { queries: { q: { coveredThrough: "2026-10-18T12:00:00.000Z", updatedAt: "2026-10-18T12:01:00Z" } } };
  const backfill = { queries: { q: { coveredThrough: "2020-01-02T00:00:00.000Z", updatedAt: "2026-11-29T12:00:00Z" } } };
  for (const [left, right] of [[recent, backfill], [backfill, recent]]) {
    assert.equal(mergeBriefingStates(left, right).queries.q.coveredThrough, "2026-10-18T12:00:00.000Z");
  }
});

test("legacy query write timestamps cannot override the last covered topic window", () => {
  const state = migrateBriefingState({});
  noteFetchedPosts(state, "example", [{ id: "123" }]);
  noteTopicRun(state, "example", "2020-01-02T00:00:00Z");
  const next = () => queryStartTime({ state, cursorKey: "example", topicId: "example", generatedAt: new Date(Date.now() + 60_000) });
  assert.equal(next(), "2020-01-02T00:00:00.000Z");
  noteQueryCoverage(state, "example", "2020-01-04T00:00:00Z");
  noteQueryCoverage(state, "example", "2020-01-03T00:00:00Z");
  assert.equal(next(), "2020-01-04T00:00:00.000Z");
});

test("successful empty news collection advances only its own coverage when X fails", async () => {
  const { dir, config, state } = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("api.x.com")
    ? new Response("Bad query", { status: 400 })
    : new Response("<rss><channel></channel></rss>");
  try {
    noteTopicRun(state, "example", "2026-10-18T10:00:00Z");
    const at = new Date("2026-10-18T13:00:00Z");
    const section = await collectTopic(config, { id: "example", title: "Example", kind: "x-search", query: "example", maxPosts: 10, news: { query: "example" } }, state, at, []);
    const saved = persist(config, state, at, section);
    assert.equal(saved.topics.example.lastRunAt, "2026-10-18T10:00:00.000Z");
    assert.equal(coverageEndForQuery(saved, "google-news:example"), at.toISOString());
    assert.equal(coverageEndForQuery(saved, "example"), undefined);
  } finally { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }); }
});
