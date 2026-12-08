import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  loadBrand,
  loadUsedImageIds,
  saveUsedImageIds,
} from "./lib/config.js";
import { pickLocalImage } from "./lib/local-images.js";
import {
  attributionHtml,
  downloadPhoto,
  searchPhoto,
  trackDownload,
} from "./lib/unsplash.js";
import {
  attachFeaturedImageToPost,
  createDraftPost,
  getPost,
  publishPost,
  updatePostCopy,
  type FeaturedImageInput,
} from "./lib/wordpress.js";
import type { BrandConfig, GeneratedPost } from "./lib/types.js";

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

// Featured image selection, mirroring scripts/publish-wordpress.ts:
// prefer the brand's own local photos (content/images/<brand>/), otherwise
// search Unsplash with the given query. Used image IDs are tracked per
// brand so the same photo is not reused across articles. Returns the image
// plus the attribution snippet to add to the article body (Unsplash only).
async function pickFeaturedImage(
  brand: BrandConfig,
  imageSearchQuery: string
): Promise<{ image: FeaturedImageInput; attribution: string | null } | null> {
  const usedImageIds = loadUsedImageIds(brand);
  const local = pickLocalImage(brand, usedImageIds);
  if (local) {
    console.log(`[inbox] using local image ${local.filePath}`);
    usedImageIds.add(local.key);
    saveUsedImageIds(brand, usedImageIds);
    return {
      image: {
        buffer: readFileSync(local.filePath),
        filename: local.filename,
        contentType: local.contentType,
      },
      attribution: null,
    };
  }
  if (!process.env.UNSPLASH_ACCESS_KEY) {
    console.log(
      "[inbox] no local image and UNSPLASH_ACCESS_KEY not set, skipping featured image"
    );
    return null;
  }
  try {
    const photo = await searchPhoto(imageSearchQuery, usedImageIds);
    if (!photo) {
      console.warn("[inbox] no Unsplash photo found, skipping featured image");
      return null;
    }
    const downloaded = await downloadPhoto(photo);
    await trackDownload(photo);
    usedImageIds.add(photo.id);
    saveUsedImageIds(brand, usedImageIds);
    console.log(`[inbox] using Unsplash photo ${photo.id}`);
    return {
      image: {
        buffer: downloaded.buffer,
        filename: photo.filename,
        contentType: downloaded.contentType,
      },
      attribution: attributionHtml(photo),
    };
  } catch (err) {
    console.warn("[inbox] Unsplash lookup failed, continuing without image", err);
    return null;
  }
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
      const picked = await pickFeaturedImage(brand, post.imageSearchQuery);
      if (picked?.attribution) {
        post.bodyHtml = `${post.bodyHtml}\n${picked.attribution}`;
      }
      const draft = await createDraftPost(brand, post, picked?.image ?? null);
      writeResult(resultsDir, file, {
        status: "draft-created",
        brandId: post.brandId,
        wpPostId: draft.wpPostId,
        editLink: draft.editLink,
        previewLink: draft.previewLink,
        title: post.title,
        featuredImageAttached: picked !== null,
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

// Backfill requests: attach a featured image to an existing post that has
// none (e.g. posts published before the inbox route attached images).
// Request file: image-requests/<name>.json
//   { "brandId": "...", "wpPostId": 123, "imageSearchQuery": "..." }
async function processImageRequests(): Promise<void> {
  const requestsDir = path.join(ROOT, "image-requests");
  const resultsDir = path.join(ROOT, "image-results");
  for (const file of listJsonFiles(requestsDir)) {
    const resultPath = path.join(resultsDir, file);
    if (existsSync(resultPath)) continue;
    let brandId = "";
    let wpPostId = 0;
    try {
      const request = JSON.parse(
        readFileSync(path.join(requestsDir, file), "utf-8")
      ) as { brandId: string; wpPostId: number; imageSearchQuery: string };
      brandId = request.brandId;
      wpPostId = request.wpPostId;
      if (!BRAND_IDS.includes(request.brandId)) {
        throw new Error(`unknown brandId: ${String(request.brandId)}`);
      }
      if (!Number.isInteger(request.wpPostId) || request.wpPostId <= 0) {
        throw new Error("wpPostId must be a positive integer");
      }
      if (!request.imageSearchQuery) {
        throw new Error("imageSearchQuery is required");
      }
      const brand = loadBrand(request.brandId);
      const post = await getPost(brand, request.wpPostId);
      if (post.featured_media && post.featured_media > 0) {
        writeResult(resultsDir, file, {
          status: "already-has-image",
          brandId: request.brandId,
          wpPostId: request.wpPostId,
          mediaId: post.featured_media,
          sourceFile: `blog-automation/image-requests/${file}`,
          processedAt: new Date().toISOString(),
        });
        console.log(
          `[image] post #${request.wpPostId} already has featured media ${post.featured_media}`
        );
        continue;
      }
      const picked = await pickFeaturedImage(brand, request.imageSearchQuery);
      if (!picked) {
        throw new Error("no image available (no local image, Unsplash empty/unavailable)");
      }
      const altText = post.title?.raw ?? post.title?.rendered ?? "";
      const mediaId = await attachFeaturedImageToPost(
        brand,
        request.wpPostId,
        picked.image,
        altText,
        picked.attribution ?? undefined
      );
      writeResult(resultsDir, file, {
        status: "image-attached",
        brandId: request.brandId,
        wpPostId: request.wpPostId,
        mediaId,
        sourceFile: `blog-automation/image-requests/${file}`,
        processedAt: new Date().toISOString(),
      });
      console.log(
        `[image] attached media ${mediaId} to post #${request.wpPostId}`
      );
    } catch (err) {
      writeResult(resultsDir, file, {
        status: "error",
        brandId,
        wpPostId,
        sourceFile: `blog-automation/image-requests/${file}`,
        error: errorText(err),
        processedAt: new Date().toISOString(),
      });
      console.error(`[image] failed for ${file}: ${errorText(err)}`);
    }
  }
}

// Update requests: insert an HTML block into an existing post's content,
// just before the first occurrence of an anchor string (e.g. an <h2>
// heading). Used to add a section to an already-published article after
// the owner OKs the addition. The rest of the live content (including any
// image attribution appended earlier) is preserved exactly.
// Request file: update-requests/<name>.json
//   { "brandId": "...", "wpPostId": 123, "anchor": "<h2>...</h2>",
//     "insertHtml": "<h2>...</h2>..." }
// Safety: if the anchor is missing, or the insert already appears in the
// content, nothing is changed and the result says so.
async function processUpdateRequests(): Promise<void> {
  const requestsDir = path.join(ROOT, "update-requests");
  const resultsDir = path.join(ROOT, "update-results");
  for (const file of listJsonFiles(requestsDir)) {
    const resultPath = path.join(resultsDir, file);
    if (existsSync(resultPath)) continue;
    let brandId = "";
    let wpPostId = 0;
    try {
      const request = JSON.parse(
        readFileSync(path.join(requestsDir, file), "utf-8")
      ) as {
        brandId: string;
        wpPostId: number;
        anchor: string;
        insertHtml: string;
      };
      brandId = request.brandId;
      wpPostId = request.wpPostId;
      if (!BRAND_IDS.includes(request.brandId)) {
        throw new Error(`unknown brandId: ${String(request.brandId)}`);
      }
      if (!Number.isInteger(request.wpPostId) || request.wpPostId <= 0) {
        throw new Error("wpPostId must be a positive integer");
      }
      if (!request.anchor || !request.insertHtml) {
        throw new Error("anchor and insertHtml are required");
      }
      if (plainTextLength(request.insertHtml) < 200) {
        throw new Error("insertHtml is too short (<200 chars of text)");
      }
      const brand = loadBrand(request.brandId);
      const post = await getPost(brand, request.wpPostId);
      const rawContent =
        post.content?.raw ?? post.content?.rendered ?? "";
      if (!rawContent) {
        throw new Error(`post #${request.wpPostId} has no content`);
      }
      if (rawContent.includes(request.insertHtml.slice(0, 120))) {
        writeResult(resultsDir, file, {
          status: "already-inserted",
          brandId: request.brandId,
          wpPostId: request.wpPostId,
          link: post.link,
          sourceFile: `blog-automation/update-requests/${file}`,
          processedAt: new Date().toISOString(),
        });
        console.log(
          `[update] insert already present in post #${request.wpPostId}, skipping`
        );
        continue;
      }
      const anchorIndex = rawContent.indexOf(request.anchor);
      if (anchorIndex < 0) {
        throw new Error(
          `anchor not found in post #${request.wpPostId}: ${request.anchor.slice(0, 80)}`
        );
      }
      const newContent =
        rawContent.slice(0, anchorIndex) +
        request.insertHtml +
        "\n" +
        rawContent.slice(anchorIndex);
      const updated = await updatePostCopy(brand, request.wpPostId, {
        content: newContent,
      });
      writeResult(resultsDir, file, {
        status: "updated",
        brandId: request.brandId,
        wpPostId: request.wpPostId,
        link: updated.link,
        statusAfter: updated.status,
        sourceFile: `blog-automation/update-requests/${file}`,
        processedAt: new Date().toISOString(),
      });
      console.log(
        `[update] inserted section into post #${request.wpPostId}: ${updated.link}`
      );
    } catch (err) {
      writeResult(resultsDir, file, {
        status: "error",
        brandId,
        wpPostId,
        sourceFile: `blog-automation/update-requests/${file}`,
        error: errorText(err),
        processedAt: new Date().toISOString(),
      });
      console.error(`[update] failed for ${file}: ${errorText(err)}`);
    }
  }
}

async function main(): Promise<void> {
  await processInbox();
  await processPublishRequests();
  await processImageRequests();
  await processUpdateRequests();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
