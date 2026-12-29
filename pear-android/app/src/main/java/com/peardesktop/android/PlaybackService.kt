package com.peardesktop.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import java.net.URL
import java.util.concurrent.Executors

class PlaybackService : Service() {

    companion object {
        const val CHANNEL_ID = "pear_playback"
        const val NOTIFY_CHANNEL_ID = "pear_song_alerts"
        const val NOTIFICATION_ID = 1001

        const val ACTION_UPDATE = "com.peardesktop.android.ACTION_UPDATE"
        const val ACTION_PLAY = "com.peardesktop.android.ACTION_PLAY"
        const val ACTION_PAUSE = "com.peardesktop.android.ACTION_PAUSE"
        const val ACTION_NEXT = "com.peardesktop.android.ACTION_NEXT"
        const val ACTION_PREV = "com.peardesktop.android.ACTION_PREV"
        const val ACTION_STOP = "com.peardesktop.android.ACTION_STOP"

        const val EXTRA_TITLE = "title"
        const val EXTRA_ARTIST = "artist"
        const val EXTRA_ALBUM = "album"
        const val EXTRA_ARTWORK = "artwork"
        const val EXTRA_IS_PAUSED = "isPaused"
        const val EXTRA_DURATION = "duration"
        const val EXTRA_POSITION = "position"

        @Volatile
        var commandListener: ((String, Long?) -> Unit)? = null
    }

    private lateinit var mediaSession: MediaSession
    private var wakeLock: PowerManager.WakeLock? = null
    private val imageExecutor = Executors.newSingleThreadExecutor()

    private var currentTitle = "Pear Desktop"
    private var currentArtist = "YouTube Music"
    private var currentAlbum = ""
    private var currentArtworkUrl = ""
    private var currentArtworkBitmap: Bitmap? = null
    private var isPaused = true
    private var durationMs = 0L
    private var positionMs = 0L

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()

        mediaSession = MediaSession(this, "PearDesktopSession").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    commandListener?.invoke("peard:play", null)
                }

                override fun onPause() {
                    commandListener?.invoke("peard:pause", null)
                }

                override fun onSkipToNext() {
                    commandListener?.invoke("peard:next-video", null)
                }

                override fun onSkipToPrevious() {
                    commandListener?.invoke("peard:previous-video", null)
                }

                override fun onSeekTo(pos: Long) {
                    commandListener?.invoke("peard:seek-to", pos / 1000L)
                }
            })
            isActive = true
        }

        val powerManager = getSystemService(POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PearDesktop:Playback").apply {
            setReferenceCounted(false)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY -> commandListener?.invoke("peard:play", null)
            ACTION_PAUSE -> commandListener?.invoke("peard:pause", null)
            ACTION_NEXT -> commandListener?.invoke("peard:next-video", null)
            ACTION_PREV -> commandListener?.invoke("peard:previous-video", null)
            ACTION_STOP -> {
                releaseWakeLock()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_UPDATE, null -> {
                if (intent != null) {
                    intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }?.let { currentTitle = it }
                    intent.getStringExtra(EXTRA_ARTIST)?.let { currentArtist = it }
                    intent.getStringExtra(EXTRA_ALBUM)?.let { currentAlbum = it }
                    val newArt = intent.getStringExtra(EXTRA_ARTWORK) ?: ""
                    isPaused = intent.getBooleanExtra(EXTRA_IS_PAUSED, isPaused)
                    durationMs = intent.getLongExtra(EXTRA_DURATION, durationMs)
                    positionMs = intent.getLongExtra(EXTRA_POSITION, positionMs)

                    if (newArt != currentArtworkUrl) {
                        currentArtworkBitmap = null
                        currentArtworkUrl = newArt
                        if (newArt.isNotBlank()) {
                            fetchArtwork(newArt)
                        }
                    }
                }
                updateMediaSession()
                if (!isPaused) acquireWakeLock() else releaseWakeLock()
                startForeground(NOTIFICATION_ID, buildNotification())
            }
        }
        return START_STICKY
    }

    private fun fetchArtwork(url: String) {
        imageExecutor.execute {
            try {
                val connection = URL(url).openConnection().apply {
                    connectTimeout = 5000
                    readTimeout = 5000
                }
                val bmp = connection.getInputStream().use { BitmapFactory.decodeStream(it) }
                if (bmp != null && url == currentArtworkUrl) {
                    currentArtworkBitmap = bmp
                    updateMediaSession()
                    val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
                    nm.notify(NOTIFICATION_ID, buildNotification())
                }
            } catch (_: Exception) {
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseWakeLock()
        imageExecutor.shutdownNow()
        mediaSession.isActive = false
        mediaSession.release()
        super.onDestroy()
    }

    private fun acquireWakeLock() {
        wakeLock?.let {
            if (!it.isHeld) it.acquire(6 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) it.release()
        }
    }

    private fun updateMediaSession() {
        val builder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, currentArtist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, currentAlbum)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs.coerceAtLeast(0L))
        currentArtworkBitmap?.let { builder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
        mediaSession.setMetadata(builder.build())

        val state = if (isPaused) PlaybackState.STATE_PAUSED else PlaybackState.STATE_PLAYING
        val playbackState = PlaybackState.Builder()
            .setActions(
                PlaybackState.ACTION_PLAY or
                    PlaybackState.ACTION_PAUSE or
                    PlaybackState.ACTION_PLAY_PAUSE or
                    PlaybackState.ACTION_SKIP_TO_NEXT or
                    PlaybackState.ACTION_SKIP_TO_PREVIOUS or
                    PlaybackState.ACTION_SEEK_TO
            )
            .setState(state, positionMs.coerceAtLeast(0L), if (isPaused) 0f else 1f)
            .build()
        mediaSession.setPlaybackState(playbackState)
    }

    @Suppress("DEPRECATION")
    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val prevAction = Notification.Action.Builder(
            android.R.drawable.ic_media_previous,
            "Précédent",
            servicePendingIntent(ACTION_PREV, 1)
        ).build()

        val playPauseAction = if (isPaused) {
            Notification.Action.Builder(
                android.R.drawable.ic_media_play,
                "Lecture",
                servicePendingIntent(ACTION_PLAY, 2)
            ).build()
        } else {
            Notification.Action.Builder(
                android.R.drawable.ic_media_pause,
                "Pause",
                servicePendingIntent(ACTION_PAUSE, 2)
            ).build()
        }

        val nextAction = Notification.Action.Builder(
            android.R.drawable.ic_media_next,
            "Suivant",
            servicePendingIntent(ACTION_NEXT, 3)
        ).build()

        val style = Notification.MediaStyle()
            .setMediaSession(mediaSession.sessionToken)
            .setShowActionsInCompactView(0, 1, 2)

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_pear_notif)
            .setContentTitle(currentTitle)
            .setContentText(currentArtist.ifBlank { "YouTube Music" })
            .setContentIntent(contentPending)
            .setOngoing(!isPaused)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(prevAction)
            .addAction(playPauseAction)
            .addAction(nextAction)
            .setStyle(style)

        currentArtworkBitmap?.let { builder.setLargeIcon(it) }
        return builder.build()
    }

    private fun servicePendingIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, PlaybackService::class.java).apply { this.action = action }
        return PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            val playbackChannel = NotificationChannel(
                CHANNEL_ID,
                "Lecture Pear Desktop",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Contrôles de lecture en arrière-plan"
                setShowBadge(false)
            }
            val alertChannel = NotificationChannel(
                NOTIFY_CHANNEL_ID,
                "Notifications chansons",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Notifications du plugin Notifications"
                setShowBadge(false)
            }
            nm.createNotificationChannel(playbackChannel)
            nm.createNotificationChannel(alertChannel)
        }
    }
}
