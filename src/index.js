// Cloudflare Worker for video streaming with caching
import {addCorsHeaders, sign} from "./utils";

export default {
    async fetch(request, env) {
        const bucketUrl = env.BACKBLAZE_S3_ENDPOINT || "https://s3.us-west-004.backblazeb2.com"
        const endpoint = env.BACKEND_API_ENDPOINT || 'https://api.swpts.site'
        const secret = env.WORKER_SECRET || 'worker-secret'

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

        const path = url.pathname.replace(/^\/stream\//, '/') // e.g. /movies/51/original/playlist.m3u8
        // Parse path: /movies/{movieId}/{quality}/{file}
        const pathMatch = path.match(/^\/movies\/([^\/]+)\/(.+)$/)
        if (!pathMatch) {
            return new Response('Invalid path', {status: 400})
        }

        // key = path
        if (!path) return new Response('missing key', {status: 400});
        const timestamp = Math.floor(Date.now() / 1000).toString(); // seconds
        const signature = await sign(path, timestamp, secret);

        // Lấy presigned URL từ backend
        const presignRes = await fetch(`${endpoint}/api/v1/file/presign-url?key=${encodeURIComponent(key)}`, {
            method: 'GET',
            headers: {
                'X-Worker-Timestamp': timestamp,
                'X-Worker-Signature': signature,
                'X-Worker-Id': 'worker-v1'
            }
        })
        if (!presignRes.ok) return new Response('Presign failed', {status: 502})
        const {success, data} = await presignRes.json()
        if (!success) return new Response('Presign failed', {status: 502})
        const {url: presignedUrl, expires: presignedExpires} = data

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
        const b2Response = await fetch(presignedUrl, {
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
        const isPlaylist = path.endsWith('.m3u8')
        const isSegment = path.endsWith('.ts')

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