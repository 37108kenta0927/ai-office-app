import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { loadBrand } from "./lib/config.js";
import { createDraftPost, getPost, publishPost } from "./lib/wordpress.js";
import type { GeneratedPost } from "./lib/types.js";

// Daily homepage blog route (added 2026-11-30 at the owner's direction):
// the chat-side daily job pushes article payloads to blog-automation/inbox/
// and publish requests to blog-automation/publish-requests/. This script is
// the only place that turns them into WordPress writes, using the
// blog-automation application passwords held in GitHub secrets. Results are
// written to draft-results/ and publish-results/ so the chat side can verify
// outcomes from the repository without any WordPress browser login.

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAND_IDS = ["onexone-hair", "horizon-hair"];

function listJsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function writeResult(dir: string, file: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, file),
    JSON.stringify(data, null, 2) + "\n",
    "utf-8"
  );
}

function jstStartOfTodayUtcIso(): string {
  const n = new Date(Date.now() + 9 * 3600_000);
  return new Date(
    Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()) -
      9 * 3600_000
  ).toISOString();
}

function plainTextLength(html: string): number {
  return html.replace(/<[^>]*>/g, " ").trim().length;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 1000);
}

async function processInbox(): Promise<void> {
  const inboxDir = path.join(ROOT, "inbox");
  const resultsDir = path.join(ROOT, "draft-results");
  for (const file of listJsonFiles(inboxDir)) {
    const resultPath = path.join(resultsDir, file);
    if (existsSync(resultPath)) continue;
    let brandId = "";
    try {
      const post = JSON.parse(
        readFileSync(path.join(inboxDir, file), "utf-8")
      ) as GeneratedPost;
      brandId = post.brandId;
      if (!BRAND_IDS.includes(post.brandId)) {
        throw new Error(`unknown brandId: ${String(post.brandId)}`);
      }
      if (!post.title || !post.slug) {
        throw new Error("payload must include title and slug");
      }
      if (!post.bodyHtml || plainTextLength(post.bodyHtml) < 800) {
        throw new Error("bodyHtml is missing or too short (<800 chars of text)");
      }
      const brand = loadBrand(post.brandId);
      const draft = await createDraftPost(brand, post);
      writeResult(resultsDir, file, {
        status: "draft-created",
        brandId: post.brandId,
        wpPostId: draft.wpPostId,
        editLink: draft.editLink,
        previewLink: draft.previewLink,
        title: post.title,
        sourceFile: `blog-automation/inbox/${file}`,
        processedAt: new Date().toISOString(),
      });
      console.log(`[inbox] draft created for ${file}: WP #${draft.wpPostId}`);
    } catch (err) {
      writeResult(resultsDir, file, {
        status: "error",
        brandId,
        sourceFile: `blog-automation/inbox/${file}`,
        error: errorText(err),
        processedAt: new Date().toISOString(),
      });
      console.error(`[inbox] failed for ${file}: ${errorText(err)}`);
    }
  }
}

async function processPublishRequests(): Promise<void> {
  const requestsDir = path.join(ROOT, "publish-requests");
  const resultsDir = path.join(ROOT, "publish-results");
  for (const file of listJsonFiles(requestsDir)) {
    const resultPath = path.join(resultsDir, file);
    if (existsSync(resultPath)) continue;
    let brandId = "";
    let wpPostId = 0;
    try {
      const request = JSON.parse(
        readFileSync(path.join(requestsDir, file), "utf-8")
      ) as { brandId: string; wpPostId: number };
      brandId = request.brandId;
      wpPostId = request.wpPostId;
      if (!BRAND_IDS.includes(request.brandId)) {
        throw new Error(`unknown brandId: ${String(request.brandId)}`);
      }
      if (!Number.isInteger(request.wpPostId) || request.wpPostId <= 0) {
        throw new Error("wpPostId must be a positive integer");
      }
      const brand = loadBrand(request.brandId);
      // No per-day publication cap here: every publish request is created
      // only after the owner explicitly OKs that article in chat, so the
      // owner's OK is the pacing control. Duplicate publishes are still
      // prevented by the draft-status check below and by result files.
      const post = await getPost(brand, request.wpPostId);
      if (post.status !== "draft") {
        throw new Error(
          `post #${request.wpPostId} is not a draft (status: ${post.status})`
        );
      }
      const published = await publishPost(brand, request.wpPostId);
      writeResult(resultsDir, file, {
        status: "published",
        brandId: request.brandId,
        wpPostId: request.wpPostId,
        link: published.link,
        dateGmt: published.date_gmt,
        sourceFile: `blog-automation/publish-requests/${file}`,
        processedAt: new Date().toISOString(),
      });
      console.log(
        `[publish] published WP #${request.wpPostId}: ${published.link}`
      );
    } catch (err) {
      writeResult(resultsDir, file, {
        status: "error",
        brandId,
        wpPostId,
        sourceFile: `blog-automation/publish-requests/${file}`,
        error: errorText(err),
        processedAt: new Date().toISOString(),
      });
      console.error(`[publish] failed for ${file}: ${errorText(err)}`);
    }
  }
}

async function main(): Promise<void> {
  await processInbox();
  await processPublishRequests();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
