package com.peardesktop.android

import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Lightweight embedded HTTP API server implementing Pear Desktop's api-server plugin
 * endpoints on Android without requiring Node.js / Hono.
 */
class LocalApiServer(
    private val getStateJson: () -> String,
    private val onCommand: (channel: String, arg: Any?) -> Unit
) {
    companion object {
        private const val TAG = "PearApiServer"
        private const val MAX_HEADERS = 64
        private const val MAX_LINE_BYTES = 8192
        private const val MAX_BODY_BYTES = 65536
        private const val REQUEST_DEADLINE_MS = 5000L
    }

    private var serverSocket: ServerSocket? = null
    @Volatile
    private var running = false
    @Volatile
    private var generation = 0L
    @Volatile
    private var authToken: String = ""
    @Volatile
    private var requireAuth: Boolean = false

    private val executor = ThreadPoolExecutor(
        4,
        16,
        30L,
        TimeUnit.SECONDS,
        ArrayBlockingQueue(32),
        ThreadPoolExecutor.AbortPolicy()
    )
    private val watchdog = Executors.newSingleThreadScheduledExecutor()
    private val activeSockets = ConcurrentHashMap.newKeySet<Socket>()

    var currentPort: Int = 26538
        private set

    @Synchronized
    fun start(port: Int = 26538, authToken: String = "", requireAuth: Boolean = false) {
        this.authToken = authToken.trim()
        this.requireAuth = requireAuth
        if (running && currentPort == port) return
        stop()
        currentPort = port
        val myGen = ++generation
        running = true

        try {
            executor.execute {
                var localSocket: ServerSocket? = null
                try {
                    localSocket = ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"))
                    synchronized(this@LocalApiServer) {
                        if (!running || generation != myGen) {
                            return@execute
                        }
                        serverSocket = localSocket
                    }
                    Log.i(TAG, "Pear API server listening on 127.0.0.1:$port")
                    while (running && generation == myGen) {
                        val client = localSocket.accept()
                        val accepted = synchronized(this@LocalApiServer) {
                            if (!running || generation != myGen) {
                                false
                            } else {
                                activeSockets.add(client)
                                true
                            }
                        }
                        if (!accepted) {
                            runCatching { client.close() }
                            continue
                        }
                        try {
                            executor.execute {
                                try {
                                    handleClient(client)
                                } finally {
                                    activeSockets.remove(client)
                                }
                            }
                        } catch (_: RejectedExecutionException) {
                            activeSockets.remove(client)
                            runCatching { client.close() }
                        }
                    }
                } catch (e: Exception) {
                    if (running && generation == myGen) {
                        Log.e(TAG, "API server error on port $port", e)
                    }
                } finally {
                    runCatching { localSocket?.close() }
                    synchronized(this@LocalApiServer) {
                        if (generation == myGen) {
                            if (serverSocket === localSocket) {
                                serverSocket = null
                            }
                            running = false
                        }
                    }
                }
            }
        } catch (e: RejectedExecutionException) {
            running = false
            Log.e(TAG, "Could not start API server: executor saturated", e)
        }
    }

    @Synchronized
    fun stop() {
        generation++
        running = false
        val s = serverSocket
        serverSocket = null
        runCatching { s?.close() }
    }

    fun shutdown() {
        val socketsToClose: List<Socket>
        synchronized(this) {
            stop()
            socketsToClose = activeSockets.toList()
            activeSockets.clear()
        }
        for (client in socketsToClose) {
            runCatching { client.close() }
        }
        watchdog.shutdownNow()
        executor.shutdownNow()
    }

    private fun readLineBounded(input: BufferedInputStream): String? {
        val buf = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) {
                return if (buf.size() == 0) null else buf.toString(Charsets.UTF_8.name())
            }
            if (b == '\n'.code) {
                val bytes = buf.toByteArray()
                val len = if (bytes.isNotEmpty() && bytes.last() == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                return String(bytes, 0, len, Charsets.UTF_8)
            }
            if (buf.size() >= MAX_LINE_BYTES) {
                throw IllegalArgumentException("Header line too long")
            }
            buf.write(b)
        }
    }

    private fun readExactBytes(input: BufferedInputStream, length: Int): ByteArray? {
        val out = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val read = input.read(out, offset, length - offset)
            if (read == -1) return null
            offset += read
        }
        return out
    }

    private fun handleClient(socket: Socket) {
        val closeTask = watchdog.schedule(
            { runCatching { socket.close() } },
            REQUEST_DEADLINE_MS,
            TimeUnit.MILLISECONDS
        )
        socket.use { s ->
            try {
                s.soTimeout = REQUEST_DEADLINE_MS.toInt()
                val input = BufferedInputStream(s.getInputStream())
                val requestLine = readLineBounded(input) ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0].uppercase()
                val rawPath = parts[1].substringBefore("?")

                var contentLength = 0
                var authorizationHeader = ""
                var headerCount = 0
                while (true) {
                    val line = readLineBounded(input) ?: break
                    if (line.isEmpty()) break
                    headerCount++
                    if (headerCount > MAX_HEADERS) {
                        writeResponse(s.getOutputStream(), 431, "Request Header Fields Too Large", """{"error":"too_many_headers"}""")
                        return
                    }
                    if (line.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = line.substringAfter(":").trim().toIntOrNull() ?: -1
                        if (contentLength < 0 || contentLength > MAX_BODY_BYTES) {
                            writeResponse(s.getOutputStream(), 400, "Bad Request", """{"error":"invalid_content_length"}""")
                            return
                        }
                    } else if (line.startsWith("Authorization:", ignoreCase = true)) {
                        authorizationHeader = line.substringAfter(":").trim()
                    }
                }

                val out = s.getOutputStream()
                if (method == "OPTIONS") {
                    writeResponse(out, 204, "No Content", "")
                    return
                }

                val body = if (contentLength > 0) {
                    val bytes = readExactBytes(input, contentLength)
                    if (bytes == null) {
                        writeResponse(out, 400, "Bad Request", """{"error":"incomplete_body"}""")
                        return
                    }
                    String(bytes, Charsets.UTF_8)
                } else {
                    ""
                }

                // Allow health check unauthenticated; enforce token when configured for all API routes
                val isHealth = method == "GET" && (rawPath == "/" || rawPath == "/api/v1/health")
                if (!isHealth && (requireAuth || authToken.isNotEmpty())) {
                    val provided = authorizationHeader.removePrefix("Bearer ").removePrefix("bearer ").trim()
                    if (authToken.isEmpty() || provided != authToken) {
                        writeResponse(out, 401, "Unauthorized", """{"error":"unauthorized"}""")
                        return
                    }
                }

                when ("$method $rawPath") {
                    "GET /", "GET /api/v1/health" -> {
                        writeResponse(out, 200, "OK", """{"ok":true,"platform":"android","port":$currentPort}""")
                    }
                    "GET /api/v1/song", "GET /api/v1/song-info" -> {
                        val mapped = mapSongInfoResponse(getStateJson())
                        if (mapped == null) {
                            writeResponse(out, 204, "No Content", "")
                        } else {
                            writeResponse(out, 200, "OK", mapped)
                        }
                    }
                    "POST /api/v1/play" -> {
                        onCommand("peard:play", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/pause" -> {
                        onCommand("peard:pause", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/toggle-play" -> {
                        onCommand("peard:toggle-play", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/next" -> {
                        onCommand("peard:next-video", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/previous" -> {
                        onCommand("peard:previous-video", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/shuffle" -> {
                        onCommand("peard:shuffle", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/toggle-mute" -> {
                        onCommand("peard:toggle-mute", null)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/seek-to" -> {
                        val obj = runCatching { JSONObject(body) }.getOrNull()
                        if (obj == null || !obj.has("seconds")) {
                            writeResponse(out, 400, "Bad Request", """{"error":"missing_seconds"}""")
                            return
                        }
                        val seconds = obj.optDouble("seconds", Double.NaN)
                        if (!seconds.isFinite() || seconds < 0.0) {
                            writeResponse(out, 400, "Bad Request", """{"error":"invalid_seconds"}""")
                            return
                        }
                        onCommand("peard:seek-to", seconds)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/volume" -> {
                        val obj = runCatching { JSONObject(body) }.getOrNull()
                        if (obj == null || !obj.has("volume")) {
                            writeResponse(out, 400, "Bad Request", """{"error":"missing_volume"}""")
                            return
                        }
                        val vol = obj.optInt("volume", -1)
                        if (vol !in 0..100) {
                            writeResponse(out, 400, "Bad Request", """{"error":"invalid_volume"}""")
                            return
                        }
                        onCommand("peard:update-volume", vol)
                        writeResponse(out, 204, "No Content", "")
                    }
                    else -> {
                        writeResponse(out, 404, "Not Found", """{"error":"not_found"}""")
                    }
                }
            } catch (_: Exception) {
            } finally {
                closeTask.cancel(false)
            }
        }
    }

    private fun mapSongInfoResponse(rawJson: String): String? {
        val src = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
        val title = src.optString("title", "")
        val artist = src.optString("artist", "")
        val videoId = src.optString("videoId", "")
        if (title.isBlank() && artist.isBlank() && videoId.isBlank()) return null

        val durationMs = src.optDouble("duration", 0.0)
        val positionMs = src.optDouble("position", 0.0)
        val out = JSONObject()
        out.put("title", title)
        out.put("artist", artist)
        out.put("album", src.optString("album", ""))
        out.put("videoId", videoId)
        out.put("imageSrc", src.optString("artwork", ""))
        out.put("isPaused", src.optBoolean("isPaused", true))
        out.put("songDuration", (durationMs / 1000.0).coerceAtLeast(0.0))
        out.put("elapsedSeconds", (positionMs / 1000.0).coerceAtLeast(0.0))
        return out.toString()
    }

    private fun writeResponse(out: OutputStream, status: Int, statusText: String, json: String) {
        val bytes = json.toByteArray(Charsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 $status $statusText\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
            append("Access-Control-Allow-Headers: Content-Type, Authorization\r\n")
            if (bytes.isNotEmpty()) {
                append("Content-Type: application/json; charset=utf-8\r\n")
            }
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n\r\n")
        }
        out.write(headers.toByteArray(Charsets.UTF_8))
        if (bytes.isNotEmpty()) out.write(bytes)
        out.flush()
    }
}
