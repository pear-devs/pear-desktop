package com.peardesktop.android

import android.util.Log
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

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
    }

    private var serverSocket: ServerSocket? = null
    private var running = false
    private val executor = Executors.newCachedThreadPool()
    var currentPort: Int = 26538
        private set

    @Synchronized
    fun start(port: Int = 26538) {
        if (running && currentPort == port) return
        stop()
        currentPort = port
        running = true
        executor.execute {
            try {
                serverSocket = ServerSocket(port, 16, InetAddress.getByName("0.0.0.0"))
                Log.i(TAG, "Pear API server listening on port $port")
                while (running) {
                    val client = serverSocket?.accept() ?: break
                    executor.execute { handleClient(client) }
                }
            } catch (e: Exception) {
                if (running) Log.e(TAG, "API server error on port $port", e)
            } finally {
                running = false
            }
        }
    }

    @Synchronized
    fun stop() {
        running = false
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
    }

    private fun handleClient(socket: Socket) {
        socket.use { s ->
            try {
                s.soTimeout = 5000
                val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0].uppercase()
                val rawPath = parts[1].substringBefore("?")

                var contentLength = 0
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    if (line.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = line.substringAfter(":").trim().toIntOrNull() ?: 0
                    }
                }

                val body = if (contentLength > 0 && contentLength < 65536) {
                    val buf = CharArray(contentLength)
                    val read = reader.read(buf, 0, contentLength)
                    if (read > 0) String(buf, 0, read) else ""
                } else {
                    ""
                }

                val out = s.getOutputStream()
                if (method == "OPTIONS") {
                    writeResponse(out, 204, "No Content", "")
                    return
                }

                when ("$method $rawPath") {
                    "GET /", "GET /api/v1/health" -> {
                        writeResponse(out, 200, "OK", """{"ok":true,"platform":"android","port":$currentPort}""")
                    }
                    "GET /api/v1/song", "GET /api/v1/song-info" -> {
                        writeResponse(out, 200, "OK", getStateJson())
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
                        val seconds = runCatching { JSONObject(body).optDouble("seconds", 0.0) }.getOrDefault(0.0)
                        onCommand("peard:seek-to", seconds)
                        writeResponse(out, 204, "No Content", "")
                    }
                    "POST /api/v1/volume" -> {
                        val vol = runCatching { JSONObject(body).optInt("volume", 100) }.getOrDefault(100)
                        onCommand("peard:update-volume", vol)
                        writeResponse(out, 204, "No Content", "")
                    }
                    else -> {
                        writeResponse(out, 404, "Not Found", """{"error":"not_found"}""")
                    }
                }
            } catch (_: Exception) {
            }
        }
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
