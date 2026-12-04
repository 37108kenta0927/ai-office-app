import { fetchWithRetry } from "./http.js";
import type { BrandConfig, GeneratedPost, PublishedDraft } from "./types.js";

function authHeader(brand: BrandConfig): string {
  const appPassword = process.env[brand.wpAppPasswordSecret];
  if (!appPassword) {
    throw new Error(
      `env var ${brand.wpAppPasswordSecret} is not set (WordPress Application Password)`
    );
  }
  const token = Buffer.from(`${brand.wpUser}:${appPassword}`).toString(
    "base64"
  );
  return `Basic ${token}`;
}

/**
 * siteUrlがサブディレクトリ(例: https://example.com/horizon/)の場合、
 * new URL()に先頭スラッシュ付きパスを渡すとオリジン直下に解決されてしまい
 * サブディレクトリ部分が消えてしまう。相対パスとして解決することで、
 * ルートドメインのサイトとサブディレクトリのサイトの両方に対応する。
 */
function resolveUrl(brand: BrandConfig, relativePath: string): string {
  const base = brand.siteUrl.endsWith("/") ? brand.siteUrl : `${brand.siteUrl}/`;
  const cleanPath = relativePath.replace(/^\/+/, "");
  return new URL(cleanPath, base).toString();
}

function apiUrl(brand: BrandConfig, path: string): string {
  return resolveUrl(brand, `wp-json/wp/v2${path}`);
}

async function wpFetch<T>(
  brand: BrandConfig,
  path: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetchWithRetry(apiUrl(brand, path), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader(brand),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `WordPress API error ${res.status} on ${path}: ${body.slice(0, 500)}`
    );
  }
  return res.json() as Promise<T>;
}

async function resolveCategoryIds(
  brand: BrandConfig,
  names: string[]
): Promise<number[]> {
  const ids: number[] = [];
  for (const name of names) {
    const found = await wpFetch<{ id: number }[]>(
      brand,
      `/categories?search=${encodeURIComponent(name)}`
    );
    if (found.length > 0) {
      ids.push(found[0].id);
      continue;
    }
    const created = await wpFetch<{ id: number }>(brand, "/categories", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    ids.push(created.id);
  }
  return ids;
}

/**
 * SEOプラグイン固有のメタキーはサイトごとに異なる（Yoast/RankMath/AIOSEO等）。
 * REST APIでの上書きにはプラグイン側でメタフィールドをshow_in_restする設定が必要な場合がある。
 * ここではベストエフォートで代表的なキーを試し、失敗しても投稿自体は継続する。
 */
async function trySetSeoMeta(
  brand: BrandConfig,
  postId: number,
  post: GeneratedPost
): Promise<void> {
  const candidateMeta = {
    // Yoast SEO
    _yoast_wpseo_title: post.title,
    _yoast_wpseo_metadesc: post.metaDescription,
    // RankMath
    rank_math_title: post.title,
    rank_math_description: post.metaDescription,
    // このリポジトリ独自: テーマ側でJSON-LDを出力する場合に参照するキー
    blog_automation_json_ld: JSON.stringify(post.jsonLd),
  };
  try {
    await wpFetch(brand, `/posts/${postId}`, {
      method: "POST",
      body: JSON.stringify({ meta: candidateMeta }),
    });
  } catch (err) {
    console.warn(
      `[wordpress] SEO meta update failed (要: サイト側でメタフィールドをREST公開する設定). ` +
        `記事本文・下書き自体は作成済みなので手動でメタを設定してください。`,
      err
    );
  }
}

export interface FeaturedImageInput {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

/**
 * 画像データをWordPressのメディアライブラリにアップロードし、メディアIDを返す。
 * 失敗してもアイキャッチなしで記事作成は継続する。
 */
async function uploadFeaturedImage(
  brand: BrandConfig,
  image: FeaturedImageInput,
  altText: string
): Promise<number | null> {
  try {
    const uploadRes = await fetchWithRetry(apiUrl(brand, "/media"), {
      method: "POST",
      headers: {
        Authorization: authHeader(brand),
        "Content-Type": image.contentType,
        "Content-Disposition": `attachment; filename="${image.filename}"`,
      },
      // Node実行時のfetch(undici)はBufferをそのまま受け付けるが、
      // DOM由来のBodyInit型定義とNodeのBuffer型の間にlib上の非互換があるためキャストする。
      body: image.buffer as BodyInit,
    });
    if (!uploadRes.ok) {
      throw new Error(
        `media upload failed: ${uploadRes.status} ${await uploadRes.text()}`
      );
    }
    const media = (await uploadRes.json()) as { id: number };

    await wpFetch(brand, `/media/${media.id}`, {
      method: "POST",
      body: JSON.stringify({ alt_text: altText, caption: altText }),
    });

    return media.id;
  } catch (err) {
    console.warn(
      "[wordpress] featured image upload failed, continuing without one",
      err
    );
    return null;
  }
}

export async function createDraftPost(
  brand: BrandConfig,
  post: GeneratedPost,
  featuredImage?: FeaturedImageInput | null
): Promise<PublishedDraft> {
  const categoryIds = await resolveCategoryIds(brand, brand.categories);
  const featuredMediaId = featuredImage
    ? await uploadFeaturedImage(brand, featuredImage, post.title)
    : null;
  const created = await wpFetch<{
    id: number;
    link: string;
  }>(brand, "/posts", {
    method: "POST",
    body: JSON.stringify({
      title: post.title,
      content: post.bodyHtml,
      excerpt: post.metaDescription,
      slug: post.slug,
      status: "draft",
      categories: categoryIds,
      // コメント・トラックバックは企業ブログでは不要かつスパムの温床になるため常に無効化する
      comment_status: "closed",
      ping_status: "closed",
      ...(featuredMediaId ? { featured_media: featuredMediaId } : {}),
    }),
  });
  await trySetSeoMeta(brand, created.id, post);
  const editLink = resolveUrl(
    brand,
    `wp-admin/post.php?post=${created.id}&action=edit`
  );
  return {
    ...post,
    wpPostId: created.id,
    editLink,
    previewLink: created.link,
    autoPublished: false,
  };
}

export async function publishPost(
  brand: BrandConfig,
  wpPostId: number,
  publishedAt = new Date()
): Promise<{ link: string; status: string; date_gmt: string | null }> {
  // WordPress otherwise preserves the draft timestamp on some installations.
  // Set an explicit UTC publication time so chronological listings and the
  // JST one-post-per-day gate use the same publication event.
  const dateGmt = publishedAt.toISOString().replace(/\.\d{3}Z$/, "");
  const updated = await wpFetch<{ link: string; status: string; date_gmt: string | null }>(
    brand,
    `/posts/${wpPostId}`,
    {
      method: "POST",
      body: JSON.stringify({ status: "publish", date_gmt: dateGmt }),
    }
  );
  if (updated.status !== "publish" || !updated.date_gmt) {
    throw new Error(`WordPress did not confirm publication for post #${wpPostId}`);
  }
  return updated;
}

export interface WordPressPost {
  id: number;
  status: string;
  featured_media?: number;
  date_gmt: string | null;
  modified_gmt: string | null;
  link: string;
  title: { raw?: string; rendered?: string };
  content: { raw?: string; rendered?: string };
  excerpt: { raw?: string; rendered?: string };
  meta?: Record<string, unknown>;
  yoast_head_json?: Record<string, unknown>;
}

/**
 * Upload an image and set it as the featured image of an existing post
 * (used to backfill images onto already-published posts). When an
 * attribution snippet is given and the post does not already credit
 * Unsplash, it is appended to the post content.
 */
export async function attachFeaturedImageToPost(
  brand: BrandConfig,
  wpPostId: number,
  image: FeaturedImageInput,
  altText: string,
  attribution?: string
): Promise<number> {
  const mediaId = await uploadFeaturedImage(brand, image, altText);
  if (!mediaId) {
    throw new Error(`featured image upload failed for post #${wpPostId}`);
  }
  const current = await getPost(brand, wpPostId);
  const rawContent = current.content?.raw ?? current.content?.rendered ?? "";
  const body: Record<string, unknown> = { featured_media: mediaId };
  if (attribution && rawContent && !rawContent.includes("unsplash.com")) {
    body.content = `${rawContent}\n${attribution}`;
  }
  await wpFetch(brand, `/posts/${wpPostId}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return mediaId;
}

/** Fetch the current WordPress copy. Never rely on an old Issue preview. */
export async function getPost(brand: BrandConfig, wpPostId: number): Promise<WordPressPost> {
  return wpFetch<WordPressPost>(brand, `/posts/${wpPostId}?context=edit`);
}

export async function updatePostCopy(
  brand: BrandConfig,
  wpPostId: number,
  copy: { title?: string; content?: string; excerpt?: string }
): Promise<WordPressPost> {
  return wpFetch<WordPressPost>(brand, `/posts/${wpPostId}`, {
    method: "POST",
    body: JSON.stringify(copy),
  });
}

/** A brand may publish at most one post in a Japan calendar day. */
export async function hasPublishedSince(brand: BrandConfig, afterUtc: string): Promise<boolean> {
  const posts = await wpFetch<WordPressPost[]>(
    brand,
    `/posts?status=publish&after=${encodeURIComponent(afterUtc)}&per_page=1&context=edit`
  );
  return posts.length > 0;
}
