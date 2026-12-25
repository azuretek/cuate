package com.azuretek.cuate

import android.graphics.Bitmap
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertTrue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The shared seam for a page fixture from core/test (the test APK's assets are that folder): boot the real page in this
 * shell's own web view, run the fixture in it, and read the verdict the fixture leaves on a window global once it is set.
 * The same fixture is the iOS UI test's and the desktop smoke's, so each platform is judged by one script.
 */
object PageFixture {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()

    private fun webView(group: ViewGroup): WebView? {
        for (i in 0 until group.childCount) {
            val child = group.getChildAt(i)
            if (child is WebView) return child
            if (child is ViewGroup) webView(child)?.let { return it }
        }
        return null
    }

    fun evaluate(scenario: ActivityScenario<MainActivity>, script: String): String {
        val done = CountDownLatch(1)
        var result = "null"
        scenario.onActivity { activity ->
            val view = webView(activity.findViewById(android.R.id.content))!!
            view.evaluateJavascript(script) { value -> result = value; done.countDown() }
        }
        assertTrue("JavaScript callback timed out", done.await(JS_ANSWER_SECONDS, TimeUnit.SECONDS))
        return result
    }

    /** Boots the page to its first screen and runs [asset] after [prelude], without waiting for what it reports. */
    fun start(scenario: ActivityScenario<MainActivity>, asset: String, prelude: String = "") {
        val booted = System.nanoTime() + TimeUnit.SECONDS.toNanos(30)
        while (evaluate(scenario, "document.querySelector('app-root')?.phase === 'onboarding'") != "true") {
            assertTrue("Empty test app did not boot", System.nanoTime() < booted)
            instrumentation.waitForIdleSync()
        }
        val source = instrumentation.context.assets.open(asset).bufferedReader().use { it.readText() }
        evaluate(scenario, prelude + "\n" + source + "\n;true")
    }

    /** Boots the page to its first screen, runs [asset], and returns the JSON of window.[proof] once the fixture sets it. */
    fun run(scenario: ActivityScenario<MainActivity>, asset: String, proof: String, seconds: Long = 90): JSONObject {
        start(scenario, asset)
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        val read = "(() => { const p = window." + proof + "; return p ? JSON.stringify(p) : null; })()"
        while (System.nanoTime() < deadline) {
            val answer = evaluate(scenario, read)
            if (answer != "null") return JSONObject(JSONObject("{\"s\":$answer}").getString("s"))
            Thread.sleep(250)
        }
        throw AssertionError("the fixture $asset never set window.$proof" + SystemSurface.failureSuffix())
    }

    /**
     * The words of the fixture's marker that start with [prefix] (an output element's label, the same marker the iOS UI
     * test reads from the accessibility tree), or null while the page shows none.
     */
    fun marker(scenario: ActivityScenario<MainActivity>, prefix: String): String? {
        val read = "(() => { const p = " + JSONObject.quote(prefix) + "; const m = [...document.querySelectorAll('output')]" +
            ".map((o) => o.getAttribute('aria-label') || o.textContent || '').find((t) => t.startsWith(p)); return m === undefined ? null : m; })()"
        val answer = evaluate(scenario, read)
        return if (answer == "null") null else JSONObject("{\"s\":$answer}").getString("s")
    }

    /** Reads [marker] until it starts with one of [ends], or [seconds] pass; the last reading, or null if none came. */
    fun awaitMarker(scenario: ActivityScenario<MainActivity>, prefix: String, ends: List<String>, seconds: Long): String? {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        var last: String? = null
        while (System.nanoTime() < deadline) {
            val now = marker(scenario, prefix)
            last = now
            if (now != null && ends.any { now.startsWith(it) }) return now
            Thread.sleep(250)
        }
        return last
    }

    /** Where this shell's web view is on screen, in pixels: left, top, width and height. */
    fun webViewOnScreen(scenario: ActivityScenario<MainActivity>): IntArray {
        val box = IntArray(4)
        val done = CountDownLatch(1)
        scenario.onActivity { activity ->
            val view = webView(activity.findViewById(android.R.id.content))!!
            val at = IntArray(2)
            view.getLocationOnScreen(at)
            box[0] = at[0]; box[1] = at[1]; box[2] = view.width; box[3] = view.height
            done.countDown()
        }
        assertTrue("The web view was not measured", done.await(JS_ANSWER_SECONDS, TimeUnit.SECONDS))
        return box
    }

    /** The screen pixel for a point the page names in its own coordinates, in a viewport [width] by [height]. */
    fun screenPoint(scenario: ActivityScenario<MainActivity>, x: Double, y: Double, width: Double, height: Double): IntArray {
        val box = webViewOnScreen(scenario)
        return intArrayOf(box[0] + (x / width * box[2]).toInt(), box[1] + (y / height * box[3]).toInt())
    }

    /** One capture of the whole screen, as the system draws it. The caller recycles it. */
    fun screen(): Bitmap = requireNotNull(instrumentation.uiAutomation.takeScreenshot()) { "no screenshot" }

    /** One screen pixel as red, green and blue, or null where the point is off the screen. */
    fun pixel(x: Int, y: Int): IntArray? {
        val shot = screen()
        try {
            if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) return null
            val c = shot.getPixel(x, y)
            return intArrayOf((c shr 16) and 0xff, (c shr 8) and 0xff, c and 0xff)
        } finally {
            shot.recycle()
        }
    }

    /** One press of a finger at a screen pixel, through the system's input, so the page sees a person's gesture. */
    fun tap(x: Int, y: Int) {
        val automation = instrumentation.uiAutomation
        val at = SystemClock.uptimeMillis()
        for ((action, time) in listOf(MotionEvent.ACTION_DOWN to at, MotionEvent.ACTION_UP to at + 80)) {
            val event = MotionEvent.obtain(at, time, action, x.toFloat(), y.toFloat(), 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            assertTrue("the system refused the press at $x,$y", automation.injectInputEvent(event, true))
            event.recycle()
        }
    }

    /** Keeps a screenshot in the retained output directory, which AGP copies before it uninstalls the app. */
    fun keepScreenshot(name: String) {
        instrumentation.waitForIdleSync()
        val capture = requireNotNull(instrumentation.uiAutomation.takeScreenshot()) { "no screenshot" }
        val outputDir = java.io.File(requireNotNull(
            InstrumentationRegistry.getArguments().getString("additionalTestOutputDir")
        ) { "The test runner must provide a retained output directory" })
        assertTrue("Cannot create capture directory", outputDir.isDirectory || outputDir.mkdirs())
        val output = java.io.File(outputDir, name)
        output.outputStream().use {
            assertTrue("Screenshot encoding failed", capture.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
        }
        capture.recycle()
        assertTrue("Screenshot is empty", output.length() > 0)
    }
}
