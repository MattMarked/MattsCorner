import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import {
  extractInstagramHandles,
  getSeededLatestPosts,
} from '@/lib/instagram';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function resolveMarkdownPath(): string {
  const repoPath = path.join(process.cwd(), 'src/data/dublin-food.md');
  const envPath = process.env.MARKDOWN_PATH || process.env.MARKDOWN_FILE_PATH;
  if (envPath) {
    if (fs.existsSync(envPath)) {
      return envPath;
    }
    console.warn(
      `[API] Configured markdown path not found (${envPath}), falling back to ${repoPath}`
    );
  }
  return repoPath;
}

// GET /api/instagram-marquee?seed=abc&count=10
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const seed =
      searchParams.get('seed') ||
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const requestedCount = Number.parseInt(searchParams.get('count') || '10', 10);
    const count = Number.isFinite(requestedCount)
      ? Math.min(Math.max(requestedCount, 1), 20)
      : 10;

    const markdownPath = resolveMarkdownPath();
    if (!fs.existsSync(markdownPath)) {
      return NextResponse.json(
        { success: false, error: 'Markdown file not found' },
        { status: 404 }
      );
    }

    const markdown = fs.readFileSync(markdownPath, 'utf-8');
    const handles = extractInstagramHandles(markdown);
    if (handles.length === 0) {
      return NextResponse.json({
        success: true,
        seed,
        count: 0,
        data: [],
      });
    }

    const posts = await getSeededLatestPosts(handles, seed, count);

    return NextResponse.json(
      {
        success: true,
        seed,
        count: posts.length,
        data: posts,
      },
      {
        headers: {
          'Cache-Control': 'no-store, max-age=0',
        },
      }
    );
  } catch (error) {
    console.error('Error loading Instagram marquee:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to load Instagram marquee' },
      { status: 500 }
    );
  }
}
