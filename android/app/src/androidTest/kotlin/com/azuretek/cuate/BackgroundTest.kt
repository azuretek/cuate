package com.azuretek.cuate

import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit
import kotlin.math.abs

// Issue 417: a participant changing the conversation's background showed as an empty notice. The fixture
// (core/test/background-fixture.js), the one the iOS UI test runs, draws the real conversation in this shell's own web
// view for a synthetic group whose chat carries its background and whose history holds the change. This test reads the
// page's verdict (the line names who changed it, nothing is an empty notice, the backdrop is out of the timeline) and
// then the screen itself: the colour the emulator shows at a point of bare conversation must be the backdrop's, not
// the surface's (issue 544: the iOS proof's Android counterpart).
@RunWith(AndroidJUnit4::class)
class BackgroundTest {
    private val colour = intArrayOf(230, 30, 160)

    @Test
    fun backgroundIsTheBackdropAndTheChangeIsALine() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            val proof = PageFixture.run(scenario, "background-fixture.js", "backgroundProof")
            println("background proof: $proof")
            assertTrue("The conversation did not draw its background: $proof" + SystemSurface.failureSuffix(), proof.optBoolean("ok"))
            assertEquals("The change must read as a line naming who changed it", "Sam Example changed the background", proof.optString("line"))
            val where = PageFixture.marker(scenario, "where:backdrop ")
            assertTrue("The fixture named no point of bare backdrop", where != null)
            val parts = where!!.removePrefix("where:backdrop ").trim().split(" ").mapNotNull { it.toDoubleOrNull() }
            assertTrue("The point is x, y and the page's size: $where", parts.size == 4 && parts[2] > 0 && parts[3] > 0)
            val point = PageFixture.screenPoint(scenario, parts[0], parts[1], parts[2], parts[3])
            // The page can name its loaded picture before the screen has composited it, so the screen is read until it
            // shows the backdrop or the bound passes; the verdict is the last reading.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30)
            var seen: IntArray? = PageFixture.pixel(point[0], point[1])
            while (!(seen != null && matches(seen)) && System.nanoTime() < deadline) {
                instrumentation.waitForIdleSync()
                Thread.sleep(200)
                seen = PageFixture.pixel(point[0], point[1])
            }
            println("backdrop pixel at ${point[0]},${point[1]}: ${seen?.joinToString(",")}")
            assertTrue(
                "The screen shows ${seen?.joinToString(",")} behind the messages, not the backdrop's ${colour.joinToString(",")}" + SystemSurface.failureSuffix(),
                seen != null && matches(seen),
            )
        }
    }

    // The same tolerance the iOS proof reads the screen with (ios/TestSupport/BackdropReadiness.swift): forty in each channel.
    private fun matches(pixel: IntArray) = (0..2).all { abs(pixel[it] - colour[it]) <= 40 }
}
