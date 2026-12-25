import XCTest
@testable import Cuate

/// The shell's half of the parity the repository holds every client to: the
/// values it reads at runtime are the repository's, and the commands the bridge
/// answers are exactly the ones core/spec/host-bridge.json declares.
final class ShellParityTests: XCTestCase {
    func testTheProductNameComesFromTheRepositorySpec() {
        XCTAssertEqual(Naming.product, "Cuate")
        XCTAssertEqual(Naming.storeName, "Cuate Chat")
    }

    func testTheBundleIdentifierIsTheIosIdFromTheSpec() {
        XCTAssertEqual(Naming.bundleIdentifier, "com.azuretek.cuate")
    }

    func testTheBridgeAnswersExactlyTheHostBridgeSpec() {
        let declared: Set<String> = ["storage.get", "storage.set", "storage.delete", "app.info", "link.take", "app.icon", "notify", "notify.permission", "notify.take", "push.token", "contacts.edit", "open.external", "file.save", "file.open", "updates.check", "updates.releases", "updates.configure", "updates.download", "updates.install", "window.minimize", "window.toggleMaximize", "window.close", "window.appearance", "icon.redraw", "display.textScale"]
        XCTAssertEqual(HostBridge.commandNames(), declared)
    }

    // Issue 192: the build About shows, and the build the update check compares, come from the bundle.
    func testTheChannelFollowsTheVersionAndTheBuildIsTheBundleVersion() {
        XCTAssertEqual(BuildIdentity.channel(of: "0.0.1-dev.98.7699911abc"), "dev")
        XCTAssertEqual(BuildIdentity.channel(of: "1.0.0"), "stable")
        XCTAssertEqual(BuildIdentity.build, Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
        XCTAssertFalse(BuildIdentity.build.isEmpty, "a build always carries a build number")
    }

    // The feed and TestFlight's addresses are core/spec/releases.json's, so the shell holds no copy of either.
    func testTheReleaseFeedIsTheRepositorysPublicFeed() {
        XCTAssertEqual(Releases.feedURL?.absoluteString, "https://github.com/" + Naming.repo + "/releases.atom")
        XCTAssertNil(Releases.fill("{repo}/{missing}", ["repo": "a/b"]), "a half-filled address is never fetched")
    }

    func testTheFeedIsReadThroughTheFetchItIsGiven() async throws {
        let body = try await Releases.readFeed(fetch: { url in
            XCTAssertEqual(url, Releases.feedURL)
            return Data("<feed></feed>".utf8)
        })
        XCTAssertEqual(body, "<feed></feed>")
    }

    // TestFlight link: TestFlight's own scheme first, and its App Store page only when nothing claimed the scheme.
    @MainActor
    func testTestFlightOpensTheAppFirstAndFallsBackToItsStorePage() async {
        var tried: [String] = []
        let opened = await TestFlight.open { url in tried.append(url.absoluteString); return true }
        XCTAssertEqual(opened?.absoluteString, "itms-beta://")
        XCTAssertEqual(tried, ["itms-beta://"])
        tried = []
        let fallback = await TestFlight.open { url in tried.append(url.absoluteString); return url.scheme == "https" }
        XCTAssertEqual(fallback?.absoluteString, "https://apps.apple.com/app/testflight/id899247664")
        XCTAssertEqual(tried, ["itms-beta://", "https://apps.apple.com/app/testflight/id899247664"])
        let none = await TestFlight.open { _ in false }
        XCTAssertNil(none)
    }

    func testTheEngineBundleIsBundledAndDefinesItsGlobal() {
        XCTAssertTrue(Engine.makeContext() != nil, "build/engine.js must be copied in and define the engine global")
    }

    /// A bridge the test calls as the page does, its answers kept by call id instead of sent to a page.
    private func makeBridge() -> (HostBridge, () -> [String: (ok: Bool, value: Any)]) {
        let bridge = HostBridge(store: KeychainSecureStore(service: "parity.test"), commands: HostBridge.commandNames())
        var answers: [String: (ok: Bool, value: Any)] = [:]
        bridge.answered = { id, ok, value in answers[id] = (ok, value) }
        return (bridge, { answers })
    }

    // Issue 331: a pressed message notice is held until the page takes it, and taking it clears it.
    func testAPressedNoticeIsTakenOnce() {
        let (bridge, answers) = makeBridge()
        NoticeRouter.shared.hold(["chatId": "7", "messageId": "m-9"])
        bridge.dispatch(id: "1", name: "notify.take", args: [:])
        let taken = answers()["1"]
        XCTAssertEqual(taken?.ok, true)
        let target = taken?.value as? [String: Any]
        XCTAssertEqual(target?["chatId"] as? String, "7")
        XCTAssertEqual(target?["messageId"] as? String, "m-9")
        bridge.dispatch(id: "2", name: "notify.take", args: [:])
        XCTAssertTrue(answers()["2"]?.value is NSNull, "a notice is taken once")
    }

    // Issue 192: the release feed is read off the page and answered later, and a download of anything but a release is
    // refused. An iPhone installs from TestFlight, so its shell downloads nothing at all.
    func testTheReleaseFeedAnswersLaterAndADownloadOfANonReleaseIsRefused() {
        let made = makeBridge()
        var bridge: HostBridge? = made.0
        let answers = made.1
        bridge?.dispatch(id: "1", name: "updates.releases", args: [:])
        XCTAssertNil(answers()["1"], "the feed is fetched, so its answer comes later rather than in the call")
        bridge?.dispatch(id: "2", name: "updates.download", args: ["version": "../../etc"])
        XCTAssertEqual(answers()["2"]?.ok, true)
        XCTAssertEqual(answers()["2"]?.value as? Bool, false, "nothing is downloaded")
        // The feed's answer is not waited for: it reaches the network. Letting the bridge go drops it.
        bridge = nil
    }

    func testStorageRefusesBadKeysAndOversizedValues() {
        let (bridge, answers) = makeBridge()
        bridge.dispatch(id: "1", name: "storage.set", args: ["key": "Bad Key", "value": "x"])
        bridge.dispatch(id: "2", name: "storage.set", args: ["key": "ok.key", "value": String(repeating: "x", count: 9000)])
        XCTAssertEqual(answers()["1"]?.value as? Bool, false, "a key is lower-case words joined by dots")
        XCTAssertEqual(answers()["2"]?.value as? Bool, false, "a value is at most 8192 bytes")
    }
}
