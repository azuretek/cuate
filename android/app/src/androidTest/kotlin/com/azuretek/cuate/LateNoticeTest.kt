package com.azuretek.cuate

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.os.ParcelFileDescriptor
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

// Issue 414: a message notice pressed before its message reached the server. The fixture
// (core/test/late-notice-fixture.js), the one the iOS UI test runs, signs the real page in to a stand-in server and
// raises a real notice through this shell's bridge for a message that server does not have yet; this test sends the app
// to the home screen, opens the notification shade, presses that notice as a person does, and the message lands a
// moment after the press. The proof is the fixture's: the conversation the press opened brought that late message into
// view (issue 544: the iOS proof's Android counterpart).
@RunWith(AndroidJUnit4::class)
class LateNoticeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    private fun shell(command: String): String {
        val pfd = instrumentation.uiAutomation.executeShellCommand(command)
        return ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader().use { it.readText() }
    }

    private fun inFront(): Boolean {
        var resumed = false
        instrumentation.runOnMainSync {
            resumed = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).any { it is MainActivity }
        }
        return resumed
    }

    private fun until(seconds: Long, check: () -> Boolean): Boolean {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        while (System.nanoTime() < deadline) {
            if (check()) return true
            Thread.sleep(250)
        }
        return check()
    }

    /** Every window the system draws, the shade among them, which is never the active window while it is pulled down. */
    private fun roots(): List<AccessibilityNodeInfo> {
        val automation = instrumentation.uiAutomation
        val info = automation.serviceInfo
        if (info.flags and AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS == 0) {
            info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            automation.serviceInfo = info
        }
        return automation.windows.mapNotNull { it.root } + listOfNotNull(automation.rootInActiveWindow)
    }

    /** Every place the notice's words were found, for a failure to name. */
    private val seen = mutableListOf<String>()

    /**
     * The notice in the shade, found by the words it carries (its body, or the conversation it names), or null. The tree
     * is walked rather than searched by text: the system's search answers from the status bar's icon for the notice and
     * misses the shade's own row for it.
     */
    private fun notice(): AccessibilityNodeInfo? {
        val pending = roots().toMutableList()
        var visited = 0
        while (pending.isNotEmpty() && visited < 2000) {
            val node = pending.removeAt(pending.size - 1)
            visited++
            val words = (node.text ?: node.contentDescription)?.toString()?.trim() ?: ""
            if (words == "Late fixture message" || words == "Fixture Late") {
                val box = android.graphics.Rect()
                node.getBoundsInScreen(box)
                seen += words + " " + box.toShortString()
                // A row of the pulled-down shade, never the small icon the status bar shows for the same notice.
                if (box.top > 60 && !box.isEmpty) return node
            }
            for (i in 0 until node.childCount) node.getChild(i)?.let { pending += it }
        }
        return null
    }

    /** What the system's windows say, so a notice that was never found names what the shade drew instead. */
    private fun texts(): List<String> {
        val out = mutableListOf<String>()
        val pending = roots().toMutableList()
        while (pending.isNotEmpty() && out.size < 40) {
            val node = pending.removeAt(pending.size - 1)
            (node.text ?: node.contentDescription)?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let { out += it }
            for (i in 0 until node.childCount) node.getChild(i)?.let { pending += it }
        }
        return out
    }

    /**
     * Presses the notice as a finger does, at the middle of where the shade draws it, once it is on screen and has held
     * still: the shade slides the notice in, and a press while it moves lands on whatever is under it. False when it did
     * not settle.
     */
    private fun press(node: AccessibilityNodeInfo): String? {
        val box = android.graphics.Rect()
        node.getBoundsInScreen(box)
        Thread.sleep(400)
        val again = notice() ?: return null
        val settled = android.graphics.Rect()
        again.getBoundsInScreen(settled)
        if (settled.isEmpty || settled != box) return null
        // The system's own input, as a finger's tap reaches the shade, which draws outside this app's window.
        shell("input tap " + settled.centerX() + " " + settled.centerY())
        return "pressed " + again.packageName + " at " + settled.toShortString()
    }

    @Test
    fun pressedNoticeRevealsALateMessage() {
        // The sign-in asks for notifications; the person answers yes, which this grant stands in for.
        shell("pm grant " + instrumentation.targetContext.packageName + " android.permission.POST_NOTIFICATIONS")
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
        val scenario = ActivityScenario.launch<MainActivity>(intent)
        try {
            PageFixture.start(scenario, "late-notice-fixture.js")
            val posted = PageFixture.awaitMarker(scenario, "late-notice:", listOf("late-notice:posted", "late-notice:fail"), 90)
            assertTrue("The notice was not raised: ${posted ?: "no marker"}" + SystemSurface.failureSuffix(), posted == "late-notice:posted")

            // The app leaves for the home screen, so the press below is the one a person makes from the shade.
            assertTrue("the home screen was refused", instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
            assertTrue("The app did not leave for the home screen" + SystemSurface.failureSuffix(), until(30) { !inFront() })

            // The shade is opened and the notice pressed until the app is in front again; a press that only expands the
            // notice is pressed once more, and the shade is opened again if it closed without a press landing.
            val presses = mutableListOf<String>()
            var opened = 0L
            val back = until(60) {
                if (inFront()) return@until true
                val node = notice()
                if (node == null) {
                    // The shade takes a moment to come down, so it is asked for again only once it has had that moment.
                    if (System.nanoTime() - opened > TimeUnit.SECONDS.toNanos(5)) {
                        shell("cmd statusbar expand-notifications")
                        opened = System.nanoTime()
                    }
                    false
                } else {
                    presses += press(node) ?: "still moving"
                    until(10) { inFront() }
                }
            }
            assertTrue("Pressing the notice brings the app back. Each press: " + presses.joinToString(" | ") + "; the words were found at: " + seen.distinct().take(8) + "; the screen read: " + texts().take(20) + SystemSurface.failureSuffix(), back)

            val verdict = PageFixture.awaitMarker(scenario, "late-notice:", listOf("late-notice:pass", "late-notice:fail"), 60)
            println("late notice verdict: $verdict")
            assertTrue("The late message was brought into view: ${verdict ?: "no marker"}" + SystemSurface.failureSuffix(), verdict == "late-notice:pass")
            val proof = PageFixture.evaluate(scenario, "JSON.stringify(window.lateNoticeProof || null)")
            println("late notice proof: $proof")
        } finally {
            // The press brought the activity back through the system's own launch, which ActivityScenario does not
            // track, so its close cannot find the state it left; the activity is finished here instead.
            instrumentation.runOnMainSync {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).filterIsInstance<MainActivity>().forEach { it.finish() }
            }
            runCatching { scenario.close() }
        }
    }
}
