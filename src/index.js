// Cloudflare Worker for video streaming with caching
import {addCorsHeaders} from "./utils";

export default {
    async fetch(request, env) {
        const B2_BUCKET_URL = env.BACKBLAZE_S3_ENDPOINT || "https://s3.us-west-004.backblazeb2.com"

        const url = new URL(request.url)

        // CORS headers
        const corsHeaders = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Range, Content-Type',
            'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
        }

        if (request.method === 'OPTIONS') {
            return new Response(null, {headers: corsHeaders})
        }

        // Parse path: /movies/{movieId}/{quality}/{file}
        const pathMatch = url.pathname.match(/^\/movies\/([^\/]+)\/(.+)$/)
        if (!pathMatch) {
            return new Response('Invalid path', {status: 400})
        }

        const [, movieId, filePath] = pathMatch

        // B2 configuration
        const b2Url = `${B2_BUCKET_URL}/movies/${movieId}/${filePath}`

        // Check cache first
        const cache = caches.default
        const cacheKey = new Request(url.toString(), request)
        let response = await cache.match(cacheKey)

        if (response) {
            console.log('Cache HIT:', url.pathname)
            return addCorsHeaders(response, corsHeaders)
        }

        console.log('Cache MISS:', url.pathname)

        // Fetch from B2
        const b2Response = await fetch(b2Url, {
            headers: {
                'Range': request.headers.get('Range') || ''
            }
        })

        if (!b2Response.ok) {
            return new Response('Video not found', {status: 404})
        }

        // Clone response for caching
        const responseToCache = b2Response.clone()

        // Determine cache TTL based on file type
        const isPlaylist = filePath.endsWith('.m3u8')
        const isSegment = filePath.endsWith('.ts')

        let cacheTTL = 0
        if (isPlaylist) {
            cacheTTL = 300 // 5 minutes for playlists
        } else if (isSegment) {
            cacheTTL = 31536000 // 1 year for segments (immutable)
        }

        // Create response with proper headers
        const headers = new Headers(b2Response.headers)
        headers.set('Cache-Control', `public, max-age=${cacheTTL}`)

        // Set content type
        if (isPlaylist) {
            headers.set('Content-Type', 'application/vnd.apple.mpegurl')
        } else if (isSegment) {
            headers.set('Content-Type', 'video/MP2T')
        }

        // Add CORS headers
        Object.entries(corsHeaders).forEach(([key, value]) => {
            headers.set(key, value)
        })

        const finalResponse = new Response(b2Response.body, {
            status: b2Response.status,
            statusText: b2Response.statusText,
            headers
        })

        // Cache segments and playlists
        if (cacheTTL > 0 && !request.headers.get('Range')) {
            event.waitUntil(cache.put(cacheKey, responseToCache))
        }

        return finalResponse
    }
}