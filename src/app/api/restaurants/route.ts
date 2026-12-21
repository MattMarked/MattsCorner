import { NextRequest, NextResponse } from 'next/server';
import { RestaurantRepository } from '@/lib/database-turso';
import { parseMarkdownToRestaurants } from '@/lib/parser';
import fs from 'fs';
import path from 'path';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function resolveMarkdownPath(): string {
  const repoPath = path.join(process.cwd(), 'src/data/dublin-food.md');
  const envPath = process.env.MARKDOWN_PATH || process.env.MARKDOWN_FILE_PATH;
  if (envPath) {
    if (fs.existsSync(envPath)) {
      return envPath;
    }
    console.warn(`[API] Configured markdown path not found (${envPath}), falling back to ${repoPath}`);
  }
  return repoPath;
}

// GET /api/restaurants - Get all restaurants with optional filtering
export async function GET(request: NextRequest) {
  console.log(`[API] GET /api/restaurants triggered`);
  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get('category');
    const status = searchParams.get('status'); // 'completed' | 'pending'
    const search = searchParams.get('search');
    
    const repository = new RestaurantRepository();

    // Auto-initialize database if empty (only for local development and NOT during build)
    const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build';
    const existingRestaurants = await repository.getAllRestaurants();
    
    if (existingRestaurants.length === 0 && process.env.NODE_ENV === 'development' && !isBuildPhase) {
      console.log('Database is empty in development, auto-initializing from markdown...');
      
      const markdownPath = resolveMarkdownPath();

      if (fs.existsSync(markdownPath)) {
        const markdownContent = fs.readFileSync(markdownPath, 'utf-8');
        const restaurants = await parseMarkdownToRestaurants(markdownContent);

        if (restaurants.length > 0) {
          await repository.upsertRestaurants(restaurants);
          console.log(`Auto-initialized database with ${restaurants.length} restaurants`);
        }
      }
    }

    let restaurants;

    if (search) {
      restaurants = await repository.searchRestaurants(search);
    } else if (category) {
      restaurants = await repository.getRestaurantsByCategory(category);
    } else if (status) {
      const isCompleted = status === 'completed';
      restaurants = await repository.getRestaurantsByStatus(isCompleted);
    } else {
      restaurants = await repository.getAllRestaurants();
    }
    
    return NextResponse.json({
      success: true,
      data: restaurants,
      count: restaurants.length
    });
    
  } catch (error) {
    console.error('Error fetching restaurants:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch restaurants' },
      { status: 500 }
    );
  }
}

// POST /api/restaurants - Update restaurant status or refresh from markdown
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const repository = new RestaurantRepository();
    
    // Handle different POST operations
    if (body.action === 'refresh') {
      // Refresh data from markdown file
      const markdownPath = resolveMarkdownPath();
      
      if (!fs.existsSync(markdownPath)) {
        return NextResponse.json(
          { success: false, error: 'Markdown file not found' },
          { status: 404 }
        );
      }
      
      const markdownContent = fs.readFileSync(markdownPath, 'utf-8');

      // Reuse already-resolved coordinates so refresh only geocodes new/missing URLs
      const existingCoords = await repository.getExistingCoordinatesByUrl();
      const restaurants = await parseMarkdownToRestaurants(markdownContent, true, existingCoords);

      if (restaurants.length === 0) {
        return NextResponse.json(
          { success: false, error: 'No valid restaurants parsed from markdown' },
          { status: 400 }
        );
      }
      
      // Upsert parsed rows and remove entries no longer present in markdown
      await repository.upsertRestaurants(restaurants);
      const deleted = await repository.deleteRestaurantsNotIn(restaurants.map(r => r.id));
      const unresolved = restaurants.filter(r => !r.coordinates).length;
      
      return NextResponse.json({
        success: true,
        message: `Refreshed ${restaurants.length} restaurants (${deleted} removed, ${unresolved} missing coords)`,
        count: restaurants.length,
        deleted,
        unresolved
      });
      
    } else if (body.action === 'update-status' && body.id && typeof body.isCompleted === 'boolean') {
      // Update individual restaurant status
      await repository.updateRestaurantStatus(body.id, body.isCompleted);
      
      return NextResponse.json({
        success: true,
        message: 'Restaurant status updated'
      });
      
    } else {
      return NextResponse.json(
        { success: false, error: 'Invalid action or missing parameters' },
        { status: 400 }
      );
    }
    
  } catch (error) {
    console.error('Error in POST /api/restaurants:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
