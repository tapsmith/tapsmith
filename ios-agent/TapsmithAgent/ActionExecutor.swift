import XCTest
import Foundation

/// Executes UI actions using XCUITest APIs.
/// Mirrors the Android agent's ActionExecutor.kt.
class ActionExecutor {
    private let app: XCUIApplication

    /// Cached screen size, set during initialization or via `updateScreenSize`.
    /// Avoids accessing `app.windows.firstMatch.frame.size` which triggers
    /// XCUITest quiescence waits on React Native apps.
    var cachedScreenSize: CGSize?

    /// Minimum pixel margin for tapping outside an element during blur.
    private static let blurTapMarginPx: CGFloat = 50
    /// Time to wait for idle after focus/blur actions.
    private static let focusIdleTimeout: TimeInterval = 0.25

    init(app: XCUIApplication) {
        self.app = app
    }

    // MARK: - Tap Actions

    /// Tap on an element's center point, once it has stopped changing on
    /// screen (`waitUntilSettled`).
    func tap(_ element: XCUIElement) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable (may be off-screen or hidden)")
        }
        waitUntilSettled(
            element,
            deadline: TouchSettle.deadline(now: Date(), readDeadline: nil, reserveSeconds: 0)
        )
        element.tap()
    }

    // MARK: - Settling before a touch (PILOT-791)

    /// What a touch on the target would land on: where it is, and what it
    /// shows there (RGBA pixels at point resolution).
    struct SettleSample: Equatable {
        let frame: CGRect
        let pixels: [UInt8]
    }

    /// Wait until `element` stops changing on screen — its frame and the
    /// pixels inside it are the same in two consecutive samples — or the
    /// deadline passes (Playwright's "stable" check; see `TouchSettle`).
    /// The frame alone is not enough: it is the model-layer value, final from
    /// the first read while a popover is still scaling in. Each sample is one
    /// frame read plus one element screenshot (~45 ms on a simulator).
    @discardableResult
    func waitUntilSettled(_ element: XCUIElement, deadline: Date) -> TouchSettle.Outcome {
        let outcome = TouchSettle.wait(
            deadline: deadline,
            now: Date.init,
            sleep: Thread.sleep(forTimeInterval:),
            sample: { () -> SettleSample? in
                let frame = element.frame
                guard !frame.isEmpty,
                      let pixels = Self.pixels(of: element.screenshot().image) else { return nil }
                return SettleSample(frame: frame, pixels: pixels)
            }
        )
        Self.logUnsettled(outcome, "element")
        return outcome
    }

    /// `waitUntilSettled(_:deadline:)` for a touch planned at a fixed point:
    /// watches the screen region the touch lands in (the element's uncovered
    /// part). Each sample is a screenshot of just that region
    /// (`RegionScreenshot`, ~10 ms on a simulator), or, where XCTest can't
    /// take one, a whole-screen screenshot cropped to it (~120 ms).
    ///
    /// `region` is in the device's native portrait space
    /// (`HidTouch.nativeRect`), which both captures read: on a rotated screen
    /// a rect in the app's interface space lies elsewhere, or off the screen
    /// (a landscape region screenshot of it came back all black, so the
    /// settle never saw the target move).
    @discardableResult
    func waitUntilSettled(region: CGRect, deadline: Date) -> TouchSettle.Outcome {
        guard !region.isEmpty else { return .unreadable }
        var sampler = RegionSampler.forRegion(region)
        let outcome = TouchSettle.wait(
            deadline: deadline,
            now: Date.init,
            sleep: Thread.sleep(forTimeInterval:),
            sample: { () -> SettleSample? in
                sampler.sample().map { SettleSample(frame: region, pixels: $0) }
            }
        )
        Self.logUnsettled(outcome, "region \(region)")
        return outcome
    }

    /// Wait until the pixels of `region` (native portrait space, as for
    /// `waitUntilSettled(region:deadline:)`) have not changed for
    /// `ScrollStepWatch.holdSeconds`, or `deadline` passes: a scroll step's
    /// wait for its list to stop re-laying out (PILOT-998).
    @discardableResult
    func waitUntilStill(region: CGRect, deadline: Date) -> ScrollStepWatch.Outcome {
        guard !region.isEmpty else { return .unreadable }
        var sampler = RegionSampler.forRegion(region)
        return ScrollStepWatch.waitUntilStill(
            deadline: deadline,
            now: Date.init,
            sleep: Thread.sleep(forTimeInterval:),
            sample: { sampler.sample() }
        )
    }

    /// Takes one settle wait's samples of a screen region. All of a wait's
    /// samples come from the same kind of capture, so two of them never
    /// differ only in how they were taken — except once, when a region
    /// screenshot fails partway through and the rest of the wait falls back
    /// to the whole screen. That one difference reads as a change: it costs
    /// a sample and a fresh touch plan (`sawChange`), never a touch on a
    /// moving target.
    private struct RegionSampler {
        let region: CGRect
        var useRegionScreenshot: Bool

        static func forRegion(_ region: CGRect) -> RegionSampler {
            RegionSampler(region: region, useRegionScreenshot: ActionExecutor.regionScreenshotUsable())
        }

        mutating func sample() -> [UInt8]? {
            if useRegionScreenshot {
                if let image = RegionScreenshot.capture(region, of: XCUIScreen.main) {
                    return ActionExecutor.pixels(of: image, drawnAt: region.size)
                }
                useRegionScreenshot = false
                ActionExecutor.logRegionScreenshotFailedOnce(region)
            }
            // The bitmap is in native portrait however the device is turned
            // (the image's orientation turns it for display), as `region` is:
            // its scale comes from the native width, the short side of a
            // turned image.
            let screen = XCUIScreen.main.screenshot().image
            guard let cgImage = screen.cgImage else { return nil }
            let sideways: Set<UIImage.Orientation> = [.left, .right, .leftMirrored, .rightMirrored]
            let nativeWidth = sideways.contains(screen.imageOrientation) ? screen.size.height : screen.size.width
            guard nativeWidth > 0 else { return nil }
            let scale = CGFloat(cgImage.width) / nativeWidth
            let pixelRect = CGRect(
                x: region.minX * scale,
                y: region.minY * scale,
                width: region.width * scale,
                height: region.height * scale
            ).integral
            guard let cropped = cgImage.cropping(to: pixelRect) else { return nil }
            return ActionExecutor.pixels(of: cropped, drawnAt: region.size)
        }
    }

    private static var loggedRegionScreenshotUnavailable = false
    private static var loggedRegionScreenshotFailed = false

    /// Whether `RegionScreenshot` can be used; says once why not.
    private static func regionScreenshotUsable() -> Bool {
        switch RegionScreenshot.api {
        case .success:
            return true
        case .failure(let why):
            if !loggedRegionScreenshotUnavailable {
                loggedRegionScreenshotUnavailable = true
                NSLog("[ActionExecutor] XCTest's region screenshot is unavailable (\(why)); settling touches on whole-screen screenshots, ~10x slower")
            }
            return false
        }
    }

    private static func logRegionScreenshotFailedOnce(_ region: CGRect) {
        guard !loggedRegionScreenshotFailed else { return }
        loggedRegionScreenshotFailed = true
        NSLog("[ActionExecutor] XCTest's region screenshot of \(region) failed; using a whole-screen screenshot (logged once)")
    }

    private static func logUnsettled(_ outcome: TouchSettle.Outcome, _ what: String) {
        if case .stillChanging(let samples) = outcome {
            NSLog("[ActionExecutor] \(what) still changing after \(samples) samples; touching it anyway")
        }
    }

    /// RGBA pixels of `image`, drawn at point resolution so two samples
    /// compare by value.
    private static func pixels(of image: UIImage) -> [UInt8]? {
        guard let cgImage = image.cgImage, image.size.width > 0 else { return nil }
        return pixels(of: cgImage, drawnAt: image.size)
    }

    /// RGBA pixels of `image` drawn at `size` (points), so samples taken at
    /// any pixel scale compare by value. Drawn, not read from the data
    /// provider: a cropped CGImage can share its parent's whole buffer.
    fileprivate static func pixels(of image: CGImage, drawnAt size: CGSize) -> [UInt8]? {
        let width = max(1, Int(size.width.rounded()))
        let height = max(1, Int(size.height.rounded()))
        var buffer = [UInt8](repeating: 0, count: width * height * 4)
        let drawn = buffer.withUnsafeMutableBytes { bytes -> Bool in
            guard let context = CGContext(
                data: bytes.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.interpolationQuality = .low
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return drawn ? buffer : nil
    }

    /// How the agent's synthesized touch places points planned in the app's
    /// interface space now: `screen` is the app's window as the plan saw it
    /// (`TouchSpace`).
    static func touchSpace(screen: CGSize) -> TouchSpace {
        TouchSpace(screen: screen, device: currentDeviceTurn())
    }

    /// The way the device is turned now, as `HidTouch` takes it.
    static func currentDeviceTurn() -> HidTouch.DeviceTurn {
        deviceTurn(XCUIDevice.shared.orientation)
    }

    /// `XCUIDevice.orientation` as `HidTouch` takes it.
    static func deviceTurn(_ orientation: UIDeviceOrientation) -> HidTouch.DeviceTurn {
        switch orientation {
        case .portrait: return .portrait
        case .portraitUpsideDown: return .portraitUpsideDown
        case .landscapeLeft: return .landscapeLeft
        case .landscapeRight: return .landscapeRight
        default: return .other
        }
    }

    /// An XCUICoordinate at `point` in the app's interface space, which
    /// XCTest places by the app's own orientation: the fallback when a touch
    /// cannot be synthesized.
    private func interfaceCoordinate(_ point: CGPoint) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
            .withOffset(CGVector(dx: point.x, dy: point.y))
    }

    /// A planned point in whole points, as the touch has always been sent.
    private static func whole(_ point: CGPoint) -> CGPoint {
        CGPoint(x: point.x.rounded(), y: point.y.rounded())
    }

    /// Tap at `point`, planned in the app's interface space, holding the
    /// touch `hold` seconds (`TapTiming.hold(for:)`, by what the tap lands
    /// on). The synthesized touch presses it where `space` maps it.
    func tap(at point: CGPoint, in space: TouchSpace, hold: TimeInterval) {
        let point = Self.whole(point)
        if !EventSynthesizer.tap(at: space.point(point), hold: hold) {
            NSLog("[ActionExecutor] Event synthesis failed, falling back to XCUICoordinate.tap()")
            interfaceCoordinate(point).tap()
        }
    }

    /// Tap at a point in the device's native portrait space (`tapXY`, UI-mode
    /// mirror taps), holding the touch `hold` seconds. Points the agent
    /// planned itself go through `tap(at:in:hold:)`.
    func tapCoordinates(x: Int, y: Int, hold: TimeInterval) {
        if !EventSynthesizer.tap(at: CGPoint(x: x, y: y), hold: hold) {
            NSLog("[ActionExecutor] Event synthesis failed, falling back to XCUICoordinate.tap()")
            let normalized = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
            let point = normalized.withOffset(CGVector(dx: CGFloat(x), dy: CGFloat(y)))
            point.tap()
        }
    }

    /// Double-tap on an element's center point.
    func doubleTap(_ element: XCUIElement) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable")
        }
        element.doubleTap()
    }

    /// Double-tap at `point`, planned in the app's interface space (pressed
    /// where `space` maps it).
    /// Prefers a single synthesized event record carrying both taps with
    /// precise offsets — the inter-tap gap is immune to scheduling jitter
    /// under CI load. Falls back to XCUICoordinate when synthesis is
    /// unavailable, completing a partially-delivered gesture with exactly one
    /// more tap rather than re-tapping twice (which would deliver three).
    func doubleTap(at point: CGPoint, in space: TouchSpace, intervalMs: Int = 0, hold: TimeInterval) {
        let point = Self.whole(point)
        switch EventSynthesizer.doubleTap(at: space.point(point), intervalMs: intervalMs, hold: hold) {
        case .done:
            return
        case .firstTapOnly:
            NSLog("[ActionExecutor] Double-tap delivered only its first tap; completing with a single coordinate tap")
            interfaceCoordinate(point).tap()
        case .notStarted:
            NSLog("[ActionExecutor] Double-tap synthesis failed, falling back to XCUICoordinate.doubleTap()")
            interfaceCoordinate(point).doubleTap()
        }
    }

    /// Long press on an element with configurable duration.
    func longPress(_ element: XCUIElement, durationMs: Int64 = 1000) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable")
        }
        element.press(forDuration: TimeInterval(durationMs) / 1000.0)
    }

    /// Long press at `point`, planned in the app's interface space (pressed
    /// where `space` maps it).
    func longPress(at point: CGPoint, in space: TouchSpace, durationMs: Int64) {
        let point = Self.whole(point)
        let duration = TimeInterval(durationMs) / 1000.0
        if !EventSynthesizer.longPress(at: space.point(point), duration: duration) {
            interfaceCoordinate(point).press(forDuration: duration)
        }
    }

    /// Long press at a point in the device's native portrait space
    /// (`longPressXY`).
    func longPressCoordinates(x: Int, y: Int, durationMs: Int64 = 1000) {
        let duration = TimeInterval(durationMs) / 1000.0
        if !EventSynthesizer.longPress(at: CGPoint(x: x, y: y), duration: duration) {
            let normalized = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
            let point = normalized.withOffset(CGVector(dx: CGFloat(x), dy: CGFloat(y)))
            point.press(forDuration: duration)
        }
    }

    // MARK: - Text Input

    /// Type text into an element. Taps the element first to ensure focus.
    func typeText(_ element: XCUIElement, text: String, delayMs: Int = 0) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable — cannot type text")
        }
        element.tap()
        Thread.sleep(forTimeInterval: 0.05)
        if !typeViaEventSynthesizer(text, delayMs: delayMs) {
            throw AgentError.actionFailed("typeText failed to synthesize input")
        }
    }

    /// Type text into the currently focused element.
    @discardableResult
    func typeTextWithoutFocus(_ text: String, delayMs: Int = 0) -> Bool {
        typeViaEventSynthesizer(text, delayMs: delayMs)
    }

    /// Type text via EventSynthesizer (bypasses XCUITest quiescence).
    /// When delayMs is 0, sends the full string at once for speed.
    /// When delayMs > 0, types char-by-char with delays.
    @discardableResult
    func typeViaEventSynthesizer(_ text: String, delayMs: Int = 0) -> Bool {
        guard !text.isEmpty else { return true }

        if delayMs > 0 {
            let delay = TimeInterval(delayMs) / 1000.0
            var succeeded = true
            for char in text {
                if !EventSynthesizer.typeText(String(char)) {
                    succeeded = false
                }
                Thread.sleep(forTimeInterval: delay)
            }
            return succeeded
        } else {
            return EventSynthesizer.typeText(text)
        }
    }

    /// Clear text in an element by selecting all and deleting.
    func clearText(_ element: XCUIElement) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable — cannot clear text")
        }

        element.tap()
        Thread.sleep(forTimeInterval: 0.05)

        // Use Cmd+A via event synthesis to select all text, then delete.
        // XCUIKeyboardKey rawValues can't be concatenated for modifier combos —
        // we must use the EventSynthesizer's keyPress API instead.
        if EventSynthesizer.keyPress(key: "a", modifiers: .command) {
            Thread.sleep(forTimeInterval: 0.05)
            if EventSynthesizer.keyPress(key: XCUIKeyboardKey.delete.rawValue) {
                return
            }
        }

        // Fallback: triple-tap to select all, then type backspace
        element.tap()
        element.tap()
        element.tap()
        Thread.sleep(forTimeInterval: 0.05)
        element.typeText("\u{8}") // backspace character
    }

    // MARK: - Swipe Actions

    /// Swipe on an element in a given direction using event synthesis. Its
    /// frame is in the app's interface space, mapped by `space`.
    func swipe(_ element: XCUIElement, direction: String, speed: Int = 5000, distance: Double = 0.5, in space: TouchSpace) throws {
        let frame = element.frame
        guard frame.width > 0 && frame.height > 0 else {
            throw AgentError.actionFailed("Element has zero frame — cannot swipe")
        }
        try swipeRegion(frame, direction: direction, speed: speed, distance: distance, in: space)
    }

    /// Swipe on the full screen (`space`'s window) using event synthesis.
    func swipeScreen(direction: String, speed: Int = 5000, distance: Double = 0.5, in space: TouchSpace) throws {
        try swipeRegion(CGRect(origin: .zero, size: space.screen), direction: direction, speed: speed, distance: distance, in: space)
    }

    /// Swipe inside `region` (the app's interface space) from its centre
    /// (SwipeGeometry); the touch presses the swipe where `space` maps it,
    /// so it still goes `direction` on the screen as it is turned.
    /// scrollIntoView() sends the scroll container it picked (PILOT-934).
    func swipeRegion(_ region: CGRect, direction: String, speed: Int = 5000, distance: Double = 0.5, in space: TouchSpace) throws {
        guard region.width > 0 && region.height > 0 else {
            throw AgentError.actionFailed(
                "Cannot swipe in an empty region [\(Int(region.minX)),\(Int(region.minY))][\(Int(region.maxX)),\(Int(region.maxY))]"
            )
        }
        guard let points = SwipeGeometry.endpoints(in: region, direction: direction, ratio: distance) else {
            throw AgentError.actionFailed("Unknown swipe direction: \(direction). Use up/down/left/right.")
        }
        // Map speed to duration: faster speed = shorter duration
        let duration = speed >= 10000 ? 0.1 : speed <= 1000 ? 0.8 : 0.3
        if !EventSynthesizer.swipe(from: space.point(points.start), to: space.point(points.end), duration: duration) {
            throw AgentError.actionFailed("Swipe event synthesis failed")
        }
    }

    // MARK: - Scroll

    /// Scroll a container in a direction, optionally until a target element becomes visible.
    func scroll(_ element: XCUIElement, direction: String, targetSelector: ElementSelector? = nil, in space: TouchSpace) throws {
        if let target = targetSelector {
            try scrollUntilVisible(container: element, direction: direction, targetSelector: target, in: space)
        } else {
            // Single scroll gesture: swipe in the opposite direction
            let swipeDir = invertDirection(direction)
            try swipe(element, direction: swipeDir, speed: 5000, distance: 0.8, in: space)
        }
    }

    /// Scroll the full screen.
    func scrollScreen(direction: String, targetSelector: ElementSelector? = nil, in space: TouchSpace) throws {
        let swipeDir = invertDirection(direction)
        try swipeScreen(direction: swipeDir, speed: 5000, distance: 0.6, in: space)
    }

    /// Scroll a container until a target element matching the selector becomes visible.
    private func scrollUntilVisible(
        container: XCUIElement,
        direction: String,
        targetSelector: ElementSelector,
        maxScrolls: Int = 20,
        in space: TouchSpace
    ) throws {
        let swipeDir = invertDirection(direction)

        for _ in 0..<maxScrolls {
            // Check if target is already visible
            if let target = findTargetInContainer(targetSelector) {
                if target.isHittable { return }
            }

            try swipe(container, direction: swipeDir, speed: 5000, distance: 0.8, in: space)
            // Brief wait for UI to settle
            Thread.sleep(forTimeInterval: 0.25)
        }
        throw AgentError.timeout("Could not find target element after \(maxScrolls) scrolls")
    }

    /// Look for a target element matching the selector.
    private func findTargetInContainer(_ selector: ElementSelector) -> XCUIElement? {
        let predicate: NSPredicate
        if let text = selector.text {
            predicate = NSPredicate(format: "label MATCHES %@", TextMatch.exactPattern(text))
        } else if let textContains = selector.textContains {
            predicate = NSPredicate(format: "label MATCHES %@", TextMatch.containsPattern(textContains))
        } else if let contentDesc = selector.contentDesc {
            predicate = NSPredicate(format: "label == %@", contentDesc)
        } else if let id = selector.id {
            predicate = NSPredicate(format: "identifier == %@", id)
        } else {
            return nil
        }

        // Never the hooks marker or a keyboard key (NonAppElements): the
        // first match that lies outside the keyboard, among the first few.
        let query = app.descendants(matching: .any).matching(predicate).excludingHooksMarker()
        let keyboard = app.keyboards.firstMatch
        let keyboardFrame = keyboard.exists ? keyboard.frame : .zero
        for index in 0..<min(query.count, 10) {
            let elem = query.element(boundBy: index)
            guard elem.exists else { continue }
            if !NonAppElements.liesInKeyboard(elem.frame, keyboardFrame: keyboardFrame) { return elem }
        }
        return nil
    }

    // MARK: - Drag and Drop

    /// Drag between two points in the device's native portrait space, which
    /// the agent's synthesized touch takes (`dragXY` and UI-mode mirror
    /// drags send such points).
    func drag(from start: CGPoint, to end: CGPoint) throws {
        if EventSynthesizer.drag(from: start, to: end) {
            return
        }

        // Fallback to a simple release on the source point instead of attempting
        // the XCUI drag APIs, which are what poison the XCTest session on Xcode 26.
        tapCoordinates(x: Int(start.x), y: Int(start.y), hold: TapTiming.hold(for: nil))
    }

    /// Drag from one element's frame to another's, as `DragPlan` places the
    /// path. The frames are in the app's interface space as the snapshot that
    /// read them saw it (`screen` is that snapshot's window); the touch takes
    /// native portrait points, so on a turned screen the path is mapped by the
    /// way the device is turned.
    func drag(from sourceFrame: CGRect, to targetFrame: CGRect, screen: CGSize, device: HidTouch.DeviceTurn) throws {
        let points = DragPlan.nativePoints(from: sourceFrame, to: targetFrame, screen: screen, device: device)
        try drag(from: points.start, to: points.end)
    }

    // MARK: - Select Option

    /// Pick an option by text from a dropdown the caller has just opened.
    /// `shownBefore`: the frames of the texts that showed it before the
    /// dropdown opened (its trigger, the screen behind), which are not the
    /// option.
    func selectOption(_ optionText: String, shownBefore: [CGRect]) throws {
        Thread.sleep(forTimeInterval: 0.3)

        // The option's text, uncovered: more than one text can carry it (React
        // Native can expose a text and the view around it).
        // Wait only while it is not in the tree at all.
        let deadline = Date().addingTimeInterval(3)
        var (option, screen) = findOption(optionText, excluding: shownBefore)
        while option == .absent, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
            (option, screen) = findOption(optionText, excluding: shownBefore)
        }
        if case .touchable(let point, let ancestorTypes) = option {
            tap(at: point, in: Self.touchSpace(screen: screen), hold: TapTiming.hold(for: .staticText, within: ancestorTypes))
            return
        }
        // Not touchable where it is (below the fold of a scrolling list):
        // XCUIElement.tap() scrolls it into view. The first copy but those
        // shown before, as for a touchable one.
        let unshown = app.staticTexts.matching(identifier: optionText).allElementsBoundByIndex.first { text in
            guard let frame = try? text.snapshot().frame else { return false }
            return !shownBefore.contains { OcclusionAnalyzer.framesMatch($0, frame) }
        }
        if let unshown {
            unshown.tap()
            return
        }
        // Try in picker wheels
        let pickerWheel = app.pickerWheels.firstMatch
        if pickerWheel.exists {
            pickerWheel.adjust(toPickerWheelValue: optionText)
        } else {
            throw AgentError.elementNotFound("Option '\(optionText)' not found in dropdown")
        }
    }

    /// Pick an option by index from a dropdown the caller has just opened.
    func selectOptionByIndex(_ index: Int) throws {
        Thread.sleep(forTimeInterval: 0.3)

        // On iOS, pickers work differently. Try to find options in an action sheet or popup.
        let cells = app.cells
        let count = cells.count
        guard count > 0 else {
            throw AgentError.actionFailed("Could not find dropdown options after tapping element")
        }
        guard index >= 0 && index < count else {
            throw AgentError.actionFailed("Index \(index) out of range (0..\(count - 1))")
        }
        try tapOption(cells.element(boundBy: index))
    }

    /// An analyzer of the screen now, and the app's window as its snapshot
    /// saw it: the interface space its frames are in.
    private func optionAnalyzer() -> (analyzer: OcclusionAnalyzer, screen: CGSize)? {
        guard let snapshot = try? app.snapshot() else { return nil }
        let analyzer = OcclusionAnalyzer(snapshot: snapshot, screenSize: cachedScreenSize ?? snapshot.frame.size, device: Self.currentDeviceTurn())
        return (analyzer, Self.windowSize(of: snapshot, fallback: cachedScreenSize))
    }

    /// The app's window as `snapshot` saw it (its frame follows a rotation),
    /// or `fallback` when that frame is empty.
    private static func windowSize(of snapshot: XCUIElementSnapshot, fallback: CGSize?) -> CGSize {
        let size = snapshot.frame.size
        return size.width > 0 && size.height > 0 ? size : (fallback ?? size)
    }

    private func findOption(_ text: String, excluding: [CGRect]) -> (OcclusionAnalyzer.OptionText, CGSize) {
        guard let (analyzer, screen) = optionAnalyzer() else { return (.absent, .zero) }
        return (analyzer.optionText(text, excluding: excluding), screen)
    }

    /// The frames of the texts on screen that show `text` now.
    func textFrames(_ text: String) -> [CGRect] {
        optionAnalyzer()?.analyzer.textFrames(text) ?? []
    }

    /// Tap a dropdown's option (a cell picked by index) at the uncovered
    /// point the analyzer picks, held as its type and containers need
    /// (`TapTiming`), rather than through `XCUIElement.tap()`, whose hold
    /// XCTest picks. An option that cannot be touched where it is (below the
    /// fold, scrolled out of its list, covered) or is not found in the tree is
    /// left to `XCUIElement.tap()`, which scrolls it into view or fails.
    private func tapOption(_ option: XCUIElement) throws {
        guard let snap = try? option.snapshot(),
              let appSnapshot = try? app.snapshot() else {
            option.tap()
            return
        }
        let analyzer = OcclusionAnalyzer(snapshot: appSnapshot, screenSize: cachedScreenSize ?? appSnapshot.frame.size, device: Self.currentDeviceTurn())
        let target = OcclusionAnalyzer.Target(
            frame: snap.frame, elementType: snap.elementType, label: snap.label, identifier: snap.identifier
        )
        guard let point = analyzer.touchPoint(target) else {
            option.tap()
            return
        }
        tap(
            at: point,
            in: Self.touchSpace(screen: Self.windowSize(of: appSnapshot, fallback: cachedScreenSize)),
            hold: TapTiming.hold(for: snap.elementType, within: analyzer.ancestorTypes(of: target))
        )
    }

    // MARK: - Pinch Zoom

    /// How long the fingers take to move, and how long they then hold still
    /// before lifting.
    static let pinchMoveDuration: TimeInterval = 0.5
    static let pinchHoldDuration: TimeInterval = 0.25

    /// The fingers of a pinch inside `area` (screen points). Scale above 1
    /// opens them (zoom in), below 1 closes them (zoom out). Throws when the
    /// scale or the area leaves no pinch to make (PILOT-825).
    static func pinchPlan(in area: CGRect, scale: Double) throws -> PinchPlan {
        switch PinchPlan.make(in: area, scale: scale) {
        case .success(let plan):
            return plan
        case .failure(.invalidScale):
            throw AgentError.invalidRequest("Pinch scale must be a finite number above 0, got \(scale)")
        case .failure(.noChange):
            throw AgentError.invalidRequest("Pinch scale 1 would not move the fingers; use a scale below 1 to pinch in or above 1 to pinch out")
        case .failure(.areaTooSmall(let span)):
            throw AgentError.actionFailed(
                "Element's visible area is too small to pinch (its diagonal less margins is \(Int(span.rounded())) pt; two fingers need more than \(Int(PinchPlan.minimumSpan)) pt)"
            )
        }
    }

    /// Send `plan` (made in the app's interface space, its fingers pressed
    /// where `space` maps them) as one two-finger gesture. Throws when XCTest
    /// cannot synthesize it — never reports a pinch it did not send
    /// (PILOT-825).
    func pinch(_ plan: PinchPlan, in space: TouchSpace) throws {
        guard EventSynthesizer.pinch(
            space.pinch(plan),
            moveDuration: Self.pinchMoveDuration,
            holdDuration: Self.pinchHoldDuration
        ) else {
            throw AgentError.actionFailed(
                "Failed to pinch: XCTest could not synthesize the two-finger gesture on this iOS runtime"
            )
        }
    }

    // MARK: - Focus / Blur

    /// Focus an element (click to focus, typically shows keyboard for text fields).
    func focus(_ element: XCUIElement) throws {
        guard element.isHittable else {
            throw AgentError.actionFailed("Element is not hittable for focus")
        }
        element.tap()
        Thread.sleep(forTimeInterval: Self.focusIdleTimeout)
    }

    /// Blur an element by tapping outside its bounds, inside `space`'s
    /// window.
    func blur(_ element: XCUIElement, in space: TouchSpace) throws {
        let frame = element.frame
        let screenSize = space.screen

        let tapX: CGFloat
        let tapY: CGFloat

        if frame.origin.y > Self.blurTapMarginPx {
            // Tap above the element
            tapX = frame.midX
            tapY = frame.origin.y / 2
        } else if frame.maxY < screenSize.height - Self.blurTapMarginPx {
            // Tap below the element
            tapX = frame.midX
            tapY = (frame.maxY + screenSize.height) / 2
        } else if frame.origin.x > Self.blurTapMarginPx {
            // Tap left of the element
            tapX = frame.origin.x / 2
            tapY = frame.midY
        } else if frame.maxX < screenSize.width - Self.blurTapMarginPx {
            // Tap right of the element
            tapX = (frame.maxX + screenSize.width) / 2
            tapY = frame.midY
        } else {
            // Element fills the screen — tap top-left corner
            tapX = 1
            tapY = 1
        }

        // Whatever is outside the element: an unknown target.
        tap(at: CGPoint(x: tapX, y: tapY), in: space, hold: TapTiming.hold(for: nil))
        Thread.sleep(forTimeInterval: Self.focusIdleTimeout)
    }

    /// Highlight an element for debugging (validates element accessibility).
    func highlight(_ element: XCUIElement, durationMs: Int64 = 1000) throws {
        // Validate element exists and is accessible by reading frame.
        _ = element.frame
    }

    // MARK: - Key Press

    /// Send a key press event. For the back key, `waitForAnimations` waits
    /// for the app's UIKit animations to end (`AnimationsIdle`), `readScreen`
    /// reads the app's tree, and `deadline` is when the daemon stops waiting
    /// for the command.
    func pressKey(
        _ key: String,
        waitForAnimations: () -> Void,
        readScreen: () throws -> XCUIElementSnapshot,
        deadline: Date?
    ) throws {
        switch key.lowercased() {
        case "home":
            XCUIDevice.shared.press(.home)
            // Until XCTest reports the app out of the front, reading it may
            // snapshot a suspended app (CommandHandler.appIsInFront,
            // PILOT-1632): wait for that, briefly.
            let left = Date(timeIntervalSinceNow: 3)
            while Date() < left {
                var state = XCUIApplication.State.runningForeground
                _ = ObjCExceptionCatcher.catchException { state = self.app.state }
                if state != .runningForeground { break }
                Thread.sleep(forTimeInterval: 0.1)
            }
        case "volume_up", "volume_down":
            // Volume buttons are not available in the iOS Simulator.
            // On a real device this could use XCUIDevice.shared.press(.volumeUp/.volumeDown)
            throw AgentError.actionFailed("Volume buttons are not supported on iOS Simulator")
        case "enter", "return":
            typeTextWithoutFocus("\n")
        case "tab":
            typeTextWithoutFocus("\t")
        case "delete", "backspace":
            typeTextWithoutFocus("\u{8}") // backspace
        case "escape", "esc":
            // iOS doesn't have a direct escape key; try dismissing keyboard
            typeTextWithoutFocus("\n")
        case "space":
            typeTextWithoutFocus(" ")
        case "back":
            try pressBack(waitForAnimations: waitForAnimations, readScreen: readScreen, deadline: deadline)
        default:
            // Try typing the key as a character
            if key.count == 1 {
                typeTextWithoutFocus(key)
            } else {
                throw AgentError.actionFailed(
                    "Unknown key: '\(key)'. Use named keys (home, enter, delete, etc.) or single characters."
                )
            }
        }
    }

    /// iOS has no hardware back button: tap the navigation stack's own back
    /// button (`BackButton` picks it from the tree), with event synthesis (no
    /// quiescence wait). A screen without one refuses — never another bar
    /// button in its place (PILOT-1225). `readScreen` waits out a push or pop
    /// in progress; a screen with no back button (or a covered one) is read
    /// again for a moment before refusing, as a push just tapped may not have
    /// begun.
    ///
    /// Each read first waits for the app's UIKit animations to end, as an
    /// element tap does (PILOT-1129): a touch made while an alert's
    /// dismissal is still animating is dropped, though the alert has already
    /// left the tree — BACK straight after an alert's OK did nothing on iOS
    /// 27 and reported success (PILOT-1252).
    private func pressBack(
        waitForAnimations: () -> Void,
        readScreen: () throws -> XCUIElementSnapshot,
        deadline: Date?
    ) throws {
        let started = Date()
        while true {
            waitForAnimations()
            let snapshot: XCUIElementSnapshot
            do {
                snapshot = try readScreen()
            } catch {
                throw AgentError.actionFailed(
                    "Could not read the screen to find its back button: \(error.localizedDescription)"
                )
            }
            let analyzer = OcclusionAnalyzer(snapshot: snapshot, screenSize: cachedScreenSize ?? snapshot.frame.size, device: Self.currentDeviceTurn())
            let resolution = BackButton.resolve(in: analyzer)
            if case .tap(let point, let ancestorTypes) = resolution {
                tap(
                    at: point,
                    in: Self.touchSpace(screen: Self.windowSize(of: snapshot, fallback: cachedScreenSize)),
                    hold: TapTiming.hold(for: .button, within: ancestorTypes)
                )
                return
            }
            if BackButton.shouldReadAgain(started: started, now: Date(), deadline: deadline) {
                Thread.sleep(forTimeInterval: BackButton.pollSeconds)
                continue
            }
            switch resolution {
            case .covered(let by):
                throw AgentError.actionFailed("The back button is covered by \(by). Dismiss it first.")
            default:
                throw AgentError.actionFailed(
                    "No back button found. iOS does not have a hardware back button: BACK taps the "
                        + "navigation bar's back button, and this screen has none (a stack's first screen, "
                        + "a sheet or a dialog). Tap the control that closes it instead."
                )
            }
        }
    }

    // MARK: - Helpers

    private func swipeVelocity(from speed: Int) -> XCUIGestureVelocity {
        // Map Android speed (pixels/sec) to XCUIGestureVelocity
        // XCUIGestureVelocity is in points/sec
        if speed <= 1000 { return .slow }
        if speed >= 10000 { return .fast }
        return .default
    }

    private func invertDirection(_ direction: String) -> String {
        switch direction.lowercased() {
        case "down": return "up"
        case "up": return "down"
        case "left": return "right"
        case "right": return "left"
        default: return direction
        }
    }
}
