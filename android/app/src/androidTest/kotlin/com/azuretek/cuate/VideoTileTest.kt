package com.azuretek.cuate

import android.content.Intent
import android.graphics.Bitmap
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.sqrt

// Issue 415: a video in a conversation was drawn as a blank tile, because the tile's video element read only its
// metadata and a web view paints no frame for that. The fixture (core/test/video-tile-fixture.js), the one the iOS UI
// test runs, draws two synthetic video tiles in this shell's own web view, one whose server sends a poster and one
// whose server has none; this test reads each tile's own pixels from a capture of the screen, since a blank tile is
// exactly what the page cannot see about itself (issue 544: the iOS proof's Android counterpart). The clip is in the
// test APK only, so it is handed to the page rather than served by the app.
@RunWith(AndroidJUnit4::class)
class VideoTileTest {
    private val tiles = listOf("Play poster-clip.mp4", "Play plain-clip.mp4")

    @Test
    fun videoTilesShowAPicture() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            val clip = instrumentation.context.assets.open("live-photo-fixture.mp4").use { it.readBytes() }
            PageFixture.start(scenario, "video-tile-fixture.js", "window.fixtureVideoBase64 = " + JSONObject.quote(Base64.encodeToString(clip, Base64.NO_WRAP)) + ";")
            val drawn = PageFixture.awaitMarker(scenario, "video:", listOf("video:ready", "video:fail"), 120)
            assertTrue("the video tile fixture did not draw: ${drawn ?: "no marker"}" + SystemSurface.failureSuffix(), drawn?.startsWith("video:ready") == true)
            println("video tile fixture: $drawn")

            // A frame can take a moment to decode after the tile is drawn, so each tile is read until it shows a picture
            // or the bound passes; the verdict is the last reading of each. Each tile is cut out of one capture of the
            // whole screen, by the box the page says the tile is in now, scaled onto the web view's place on screen.
            val readings = mutableMapOf<String, TileReading?>()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30)
            while (true) {
                val report = PageFixture.marker(scenario, "video:ready ")
                val box = PageFixture.webViewOnScreen(scenario)
                val shot = PageFixture.screen()
                try {
                    val json = report?.let { JSONObject(it.removePrefix("video:ready ")) }
                    val viewport = json?.optJSONArray("viewport")
                    val scale = if (viewport != null && viewport.getDouble(0) > 0) box[2] / viewport.getDouble(0) else 0.0
                    val boxes = json?.optJSONArray("tiles")
                    for (name in tiles) {
                        readings[name] = null
                        for (i in 0 until (boxes?.length() ?: 0)) {
                            val tile = boxes!!.getJSONObject(i)
                            if (tile.optString("label") != name) continue
                            val b = tile.getJSONArray("box")
                            val left = box[0] + (b.getDouble(0) * scale).toInt()
                            val top = box[1] + (b.getDouble(1) * scale).toInt()
                            val width = (b.getDouble(2) * scale).toInt()
                            val height = (b.getDouble(3) * scale).toInt()
                            readings[name] = TileReading.of(shot, left, top, width, height)
                        }
                    }
                } finally {
                    shot.recycle()
                }
                if (tiles.all { readings[it]?.pictured == true } || System.nanoTime() > deadline) break
                Thread.sleep(250)
            }
            for (name in tiles) {
                val reading = readings[name]
                println("video tile $name: " + (reading?.summary ?: "not on screen"))
                assertTrue("the tile $name is blank: " + (reading?.summary ?: "not on screen") + SystemSurface.failureSuffix(), reading?.pictured == true)
            }
        }
    }
}

/**
 * What a tile's pixels show, read as the iOS proof reads them: the top half of its picture inset from every edge, which
 * keeps the rounded edge, the border and the play mark at its foot out of the reading. A blank tile is one flat colour
 * there; a picture (the poster's bands, the test pattern's frame) spreads its brightness widely.
 */
class TileReading(val left: Int, val top: Int, val width: Int, val height: Int, val spread: Double, val distinct: Int) {
    val pictured: Boolean get() = width >= 40 && height >= 40 && spread >= 12 && distinct >= 8
    val summary: String get() = "at $left,$top ${width}x$height px, brightness spread " + String.format("%.1f", spread) + ", $distinct distinct colours"

    companion object {
        fun of(shot: Bitmap, left: Int, top: Int, width: Int, height: Int): TileReading? {
            if (width <= 10 || height <= 10 || left < 0 || top < 0 || left + width > shot.width || top + height > shot.height) return null
            var sum = 0.0
            var squares = 0.0
            var count = 0.0
            val colours = HashSet<Int>()
            for (y in (top + height / 10) until (top + height / 2) step 2) {
                for (x in (left + width / 10) until (left + width - width / 10) step 2) {
                    val c = shot.getPixel(x, y)
                    val r = (c shr 16) and 0xff
                    val g = (c shr 8) and 0xff
                    val b = c and 0xff
                    val lum = 0.299 * r + 0.587 * g + 0.114 * b
                    sum += lum
                    squares += lum * lum
                    count += 1
                    // Colours are counted coarsely, so the noise of one flat colour never reads as a picture.
                    colours.add(((r shr 4) shl 8) or ((g shr 4) shl 4) or (b shr 4))
                }
            }
            val mean = if (count > 0) sum / count else 0.0
            val spread = if (count > 0) sqrt(max(0.0, squares / count - mean * mean)) else 0.0
            return TileReading(left, top, width, height, spread, colours.size)
        }
    }
}
