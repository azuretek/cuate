package com.azuretek.cuate

import android.content.Intent
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

// Issue 386: pressing LIVE on a Live Photo drew an empty grey box and the motion never played. The fixture
// (core/test/live-photo-fixture.js), the one the iOS UI test runs, opens the real media viewer on a synthetic Live Photo
// in this shell's own web view; this test presses the LIVE control as a finger does, through the system's input at the
// point the page names, and reads the page's verdict: the motion played, in the still's own box, and the still came back
// when it ended (issue 544: the iOS proof's Android counterpart). The clip and the fixture's observation module are in
// the test APK only, so they are handed to the page rather than served by the app.
@RunWith(AndroidJUnit4::class)
class LivePhotoTest {
    @Test
    fun liveControlPlaysTheMotion() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            val clip = instrumentation.context.assets.open("live-photo-fixture.mp4").use { it.readBytes() }
            // The observation module, as the functions it exports: the page's own policy loads no script from elsewhere.
            val module = instrumentation.context.assets.open("live-photo-observation.js").bufferedReader().use { it.readText() }
            val names = Regex("^export function (\\w+)", RegexOption.MULTILINE).findAll(module).map { it.groupValues[1] }.toList()
            assertTrue("the observation module exports what the fixture reads: $names", names.containsAll(listOf("observeLiveMotion", "createLiveTrace", "traceCall", "recordMediaEvent", "livePhase", "recordMounts")))
            val observation = "window.fixtureObservation = (() => {\n" + module.replace(Regex("^export ", RegexOption.MULTILINE), "") +
                "\nreturn { " + names.joinToString(", ") + " };\n})();"
            PageFixture.start(scenario, "live-photo-fixture.js", "window.fixtureVideoBase64 = " + JSONObject.quote(Base64.encodeToString(clip, Base64.NO_WRAP)) + ";\n" + observation)
            val ready = PageFixture.awaitMarker(scenario, "live:", listOf("live:ready", "live:pressed", "live:pass", "live:fail"), 120)
            printTrace(scenario)
            assertTrue("live fixture readiness failed: ${ready ?: "no marker"}" + SystemSurface.failureSuffix(), ready == "live:ready")

            // A press is repeated only while the page has seen no click, so a second press never stops a motion the first
            // started; a lost press is not the defect this test is about.
            val presses = mutableListOf<String>()
            var state = ready
            while (state == "live:ready" && presses.size < 3) {
                val spot = PageFixture.marker(scenario, "where:live ")
                val parts = spot?.removePrefix("where:live ")?.trim()?.split(" ")?.mapNotNull { it.toDoubleOrNull() }
                assertTrue("the page named no point for LIVE: $spot", parts != null && parts.size == 4 && parts[2] > 0 && parts[3] > 0)
                val point = PageFixture.screenPoint(scenario, parts!![0], parts[1], parts[2], parts[3])
                PageFixture.tap(point[0], point[1])
                presses += "${point[0]},${point[1]} for $spot"
                state = PageFixture.awaitMarker(scenario, "live:", listOf("live:pressed", "live:pass", "live:fail"), 10) ?: state
            }
            assertTrue("LIVE was pressed ${presses.size} times and the click never reached the page. Each press: " + presses.joinToString(" | ") + SystemSurface.failureSuffix(), state != "live:ready")
            val verdict = PageFixture.awaitMarker(scenario, "live:", listOf("live:pass", "live:fail"), 100)
            // The page's verdict in the log, passed or failed, so a run says what the motion did.
            println("live photo verdict: $verdict")
            printTrace(scenario)
            assertTrue("pressing LIVE did not play the motion: $verdict" + SystemSurface.failureSuffix(), verdict?.startsWith("live:pass") == true)
        }
    }

    private fun printTrace(scenario: ActivityScenario<MainActivity>) {
        PageFixture.marker(scenario, "live-trace:")?.let { println(it) }
    }
}
