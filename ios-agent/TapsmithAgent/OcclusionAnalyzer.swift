import XCTest

/// Decides whether an element-addressed touch would land on the element or
/// on something drawn over it (PILOT-223), from one `app.snapshot()`.
///
/// XCUITest's `isHittable` already hit-tests the element's center, and on a
/// covered element it correctly reports `false` — but the agent used to fall
/// back to a raw coordinate tap at the center whenever `isHittable` said no
/// (to survive elements XCUITest wrongly calls unhittable), and that tap
/// landed on the cover and reported success. This type supplies the missing
/// evidence: the fallback may only fire when nothing in the snapshot covers
/// the touch point.
///
/// What counts as a cover:
/// - **The software keyboard.** Its `.keyboard` element's frame understates
///   what it covers (the predictive bar above it and the globe/dictation row
///   below it are outside it — observed on iOS 26), so the covered region is
///   grown to every in-screen node in the keyboard's windows and, for a
///   keyboard docked at the bottom, to the bottom edge. A target in the
///   visible part of that area is still tappable: the touch point moves to
///   the center of what the keyboard leaves visible, the same way Playwright
///   clicks the in-viewport part of a partly scrolled-out element.
/// - **The system status bar**, when the caller says where it is: SpringBoard
///   draws it over edge-to-edge content and takes the touches in it. It clips
///   the visible area like the keyboard.
/// - **Navigation, tab, and tool bars** the target is not part of, when they
///   are drawn over it: over the content of their own container (scroll
///   content passes under a nav bar even though the bar comes first in the
///   tree) or painted after it — not over a sheet presented on top of their
///   screen. They clip the visible area like the keyboard does.
///   A bar node that fills its container, laid over content that fills it
///   too, is not a bar but the host of one (iOS 27, PILOT-1207): only the
///   controls in it cover anything.
/// - **An interactive control painted after the target** (later in a
///   pre-order walk, which is the drawing order) that is not the target's own
///   descendant and contains the touch point: a button, link, input, cell,
///   alert, sheet… This check only runs when XCUITest says the element is not
///   hittable. Plain views, texts, and images are never named: a
///   `pointerEvents="none"` overlay looks exactly like them, and on Xcode 26.6
///   it fools XCUITest's hit test as well (see `interactiveTypes`).
/// - **A loading overlay** (PILOT-979), when XCUITest says the element is not
///   hittable: a view painted after the target over the touch point that is
///   an activity or progress indicator or holds one. Apps lay one over a
///   screen while it loads, often see-through, and it takes the touches
///   though nothing in it is a control. A spinner over the point says "wait"
///   either way, so this is the one plain view that is named. A control
///   painted over it (the overlay's Cancel button) is named instead. iOS
///   lists views top to bottom rather than in drawing order, so an overlay
///   that starts above the target's container is listed before the target;
///   one listed before it, outside its ancestors and in its window, counts
///   too (PILOT-1630), when it holds nothing but plain views, images, texts
///   and the indicator.
/// - **A screen-wide overlay** (PILOT-1639), when XCUITest says the element
///   is not hittable: a plain view (`.other`) painted after the target over
///   the touch point, with a name of its own (a label or an identifier — a
///   React Native `testID`), spanning at least `overlayMinWidth` of its
///   window's width and `overlayMinHeight` of its height. The "Please wait"
///   view an app lays over a screen while it works, with no spinner and no
///   control in it, takes the touch. Both conditions keep out what passes
///   touches through and fools the hit test the same way (see
///   `interactiveTypes`): a `pointerEvents="none"` sheen over one button is
///   not screen-wide, and the full-screen wrappers React Native and its
///   libraries lay over every screen have no name. Such an overlay is
///   listed before a screen's header and body (it starts above them), so
///   one listed before the target counts too, shaped as for loading
///   overlays (PILOT-1630): holding nothing but plain views, images and
///   texts, and at least one text (a backdrop or background listed before
///   the content is drawn under it, and holds none). The cost: a named, screen-wide view that does let touches
///   through holds taps under it until it goes, or fails them as covered.
struct OcclusionAnalyzer {
    /// What the snapshot says about the target.
    enum Verdict: Equatable {
        /// Nothing covers `point` — touch there. `visible` is the part of the
        /// element left uncovered by the keyboard and bars (`point` is its
        /// center), for callers that want a different spot inside it.
        case clear(point: CGPoint, visible: CGRect)
        /// The element is covered, by the thing `by` names ("the keyboard",
        /// `button "Overlay"`).
        case covered(by: String)
        /// No part of the element is on screen.
        case offScreen
        /// The target is not hittable and could not be matched in the tree
        /// (it moved between the element read and the tree read — an
        /// animation). There is no evidence either way yet: read again, and
        /// only if it never settles fall back to `point`, as with no tree.
        case unlocated(point: CGPoint, visible: CGRect)
        /// The target was identified only from cached find-time data and
        /// nothing in the tree matches it any more — it unmounted (a screen
        /// transition while its cover was being waited out). Touching its old
        /// bounds would hit whatever replaced it.
        case gone
    }

    /// The target as last read from the device. `isLive` is false when the
    /// live element could not be read and the fields come from what was
    /// cached when the element was found; `elementType`, `label`, and
    /// `identifier` are nil when even that is unknown, and matching then
    /// falls back to the frame.
    struct Target {
        let frame: CGRect
        let elementType: XCUIElement.ElementType?
        let label: String?
        let identifier: String?
        var isLive = true
    }

    struct Node {
        let elementType: XCUIElement.ElementType
        let label: String
        let identifier: String
        let frame: CGRect
        /// One past the index of the last node in this node's subtree.
        var subtreeEnd: Int
        /// Index of the parent node (nil for the root).
        let parent: Int?
        /// Index of the top-level window node this node is in (nil for the
        /// application node itself).
        let window: Int?
        /// The node's accessibility traits (`AccessibilityTrait`), or nil
        /// when the snapshot could not say.
        var traits: UInt64? = nil
    }

    /// Smallest visible extent (points, each axis) worth touching: anything
    /// thinner risks the integer-rounded touch point landing just outside.
    static let minVisibleExtent: CGFloat = 2

    /// A keyboard whose frame ends this close to the bottom of the screen is
    /// docked; the strip below it (globe / dictation row) belongs to it.
    static let dockedKeyboardSlack: CGFloat = 120

    /// Least share of its window's width a plain view must span to be a
    /// screen-wide overlay (PILOT-1639): short of the whole width only by
    /// insets (a landscape safe area, a margin).
    static let overlayMinWidth: CGFloat = 0.9

    /// Least share of its window's height a screen-wide overlay spans: one
    /// over a screen's body under its header, or over the part of the screen
    /// it has slid in over.
    static let overlayMinHeight: CGFloat = 0.5

    /// The nodes, with an unloaded table row's contents placed at their row
    /// (`CellFrames`, PILOT-800): their snapshot frames are a placeholder on
    /// screen, which would make them covers of whatever really is there.
    let nodes: [Node]
    let screen: CGRect
    /// Each node's frame as the snapshot reported it — what a live read of
    /// the target reports too, so the target is located by it.
    private let snapshotFrames: [CGRect]

    init(nodes: [Node], screen: CGRect) {
        var placed = nodes
        // Pre-order: a parent is placed before its children. A node's
        // context is the one its parent hands its children.
        var childContexts: [CellFrames.Context] = []
        childContexts.reserveCapacity(nodes.count)
        for i in placed.indices {
            let context = placed[i].parent.map { childContexts[$0] } ?? CellFrames.Context(viewport: screen)
            let frame = CellFrames.effectiveFrame(of: nodes[i].frame, in: context)
            if frame != nodes[i].frame {
                let n = nodes[i]
                placed[i] = Node(
                    elementType: n.elementType, label: n.label, identifier: n.identifier, frame: frame,
                    subtreeEnd: n.subtreeEnd, parent: n.parent, window: n.window, traits: n.traits
                )
            }
            childContexts.append(CellFrames.childContext(of: nodes[i].elementType, frame: frame, in: context))
        }
        self.nodes = placed
        self.snapshotFrames = nodes.map(\.frame)
        self.screen = screen
    }

    /// `device` reads the way the device is turned now
    /// (`XCUIDevice.orientation`), only when the snapshot needs it: on a
    /// turned screen, iOS 26 reports the keyboard's frames in native portrait
    /// space, and they are turned into the app's (`KeyboardSpace`).
    init(snapshot: XCUIElementSnapshot, screenSize: CGSize, device: @autoclosure () -> HidTouch.DeviceTurn) {
        var nodes: [Node] = []
        func walk(_ s: XCUIElementSnapshot, window: Int?, parent: Int?) {
            let index = nodes.count
            let ownWindow = s.elementType == .window && window == nil ? index : window
            nodes.append(Node(
                elementType: s.elementType,
                label: s.label,
                identifier: s.identifier,
                frame: s.frame,
                subtreeEnd: index + 1,
                parent: parent,
                window: s.elementType == .application ? nil : ownWindow,
                traits: AccessibilityTrait.read(from: s)
            ))
            for child in s.children { walk(child, window: ownWindow, parent: index) }
            nodes[index].subtreeEnd = nodes.count
        }
        walk(snapshot, window: nil, parent: nil)
        // The app's window as the snapshot saw it: the cached screen size can
        // miss a turn Tapsmith did not make.
        let window = snapshot.frame.size.width > 0 && snapshot.frame.size.height > 0 ? snapshot.frame.size : screenSize
        self.init(
            nodes: KeyboardSpace.turnIntoInterface(nodes, screen: window, device: device()),
            screen: CGRect(origin: .zero, size: screenSize)
        )
    }

    // MARK: - Verdict

    /// `statusBar` is where the system status bar is on the screen
    /// (`KeyboardDismissPlanner.statusBarRegion`), or nil when none is shown
    /// or it was not read: it clips the target like a bar.
    func analyze(_ target: Target, isHittable: Bool, statusBar: CGRect? = nil) -> Verdict {
        var visible = target.frame.intersection(screen)
        guard !visible.isNull,
              visible.width >= Self.minVisibleExtent,
              visible.height >= Self.minVisibleExtent else {
            return .offScreen
        }

        // Not readable live and nothing cached to recognise it by: a frame
        // alone would match a same-frame cover or replacement.
        if !target.isLive, !nodes.isEmpty,
           target.elementType == nil, target.label == nil, target.identifier == nil {
            return .gone
        }
        let targetIndex = locate(target)
        if targetIndex == nil, !target.isLive, !nodes.isEmpty { return .gone }
        // A live read of an unloaded table row's content returns its
        // placeholder frame, on screen; the row itself is not (PILOT-800).
        if let t = targetIndex, nodes[t].frame != snapshotFrames[t] { return .offScreen }
        // Content scrolled past its scroll view's edge is clipped, whatever
        // is drawn there (a JS header is painted before the list, so the
        // painted-after check would not see it).
        if let t = targetIndex {
            for a in ancestors(of: t) where Self.scrollerTypes.contains(nodes[a].elementType) {
                visible = visible.intersection(nodes[a].frame)
                if visible.isNull
                    || visible.width < Self.minVisibleExtent
                    || visible.height < Self.minVisibleExtent {
                    return .offScreen
                }
            }
        }
        let keyboardWindows = self.keyboardWindows()
        let targetInKeyboard = targetIndex.map { isInKeyboard($0, keyboardWindows: keyboardWindows) } ?? false

        var clips: [(rect: CGRect, name: String)] = []
        // SpringBoard draws the status bar over the app and takes every touch
        // in it, though the app's snapshot does not hold it and XCUITest's
        // hit test passes for what is under it (PILOT-1435).
        if let statusBar { clips.append((statusBar, Self.statusBarName)) }
        if !targetInKeyboard, let region = keyboardRegion(keyboardWindows: keyboardWindows) {
            clips.append((region, "the keyboard"))
        }
        for (i, node) in nodes.enumerated() where Self.barTypes.contains(node.elementType) {
            if let w = node.window, keyboardWindows.contains(w) { continue }
            if isSelfOrAncestor(i, of: targetIndex, targetFrame: target.frame) { continue }
            if isBarHost(i) { continue }
            if !barCovers(i, target: targetIndex) { continue }
            clips.append((node.frame, describe(node)))
        }
        for clip in clips {
            visible = Self.subtract(clip.rect, from: visible)
            if visible.isNull
                || visible.width < Self.minVisibleExtent
                || visible.height < Self.minVisibleExtent {
                return .covered(by: clip.name)
            }
        }

        // A plain bar laid over the edge of the target's list (PILOT-1424): a
        // checkout bar or mini player takes the touch though nothing in it is
        // a control. Only when XCUITest says the target is not hittable: a
        // hittable one is not under it, or the bar passes touches through.
        if !isHittable, let t = targetIndex {
            for a in ancestors(of: t) where Self.barListTypes.contains(nodes[a].elementType) {
                guard let clip = plainBarsOver(a) else { continue }
                let left = visible.intersection(clip.view)
                if left.isNull || left.width < Self.minVisibleExtent || left.height < Self.minVisibleExtent {
                    // A control in the bar over the point is named first.
                    if let control = interactiveCover(of: target, at: [CGPoint(x: visible.midX, y: visible.midY)]) {
                        return .covered(by: control)
                    }
                    let over = visible
                    let bar = clip.bars.max { a, b in
                        let x = clippedFrame(of: a).intersection(over), y = clippedFrame(of: b).intersection(over)
                        return (x.isNull ? 0 : x.width * x.height) < (y.isNull ? 0 : y.width * y.height)
                    }!
                    return .covered(by: describeBar(bar) + Self.plainBarSuffix)
                }
                visible = left
            }
        }

        let point = CGPoint(x: visible.midX, y: visible.midY)
        // XCUITest's hit test passed: trust it over the snapshot (see the
        // type comment on pass-through overlays) — except about a loading
        // overlay over a text input: XCUITest calls a React Native text field
        // hittable under one, and the focusing tap then lands on the overlay.
        let hittableInput = isHittable && targetIndex.map { Self.textInputTypes.contains(nodes[$0].elementType) } == true
        if isHittable, !hittableInput { return .clear(point: point, visible: visible) }
        // Without the target's place in the tree there is no telling what is
        // drawn over it: a live target that just moved can be read again; a
        // tree that has nothing to match (no snapshot) is no evidence.
        guard let t = targetIndex else {
            return nodes.isEmpty
                ? .clear(point: point, visible: visible)
                : .unlocated(point: point, visible: visible)
        }
        // Runs of the same text as the target (a link inside a paragraph).
        let paragraph = nodes[t].parent.flatMap { nodes[$0].elementType == .staticText ? $0 : nil }

        var cover: Int?
        var loading: Int?
        var overlay: Int?
        let windowFrame = nodes[t].window.map { nodes[$0].frame } ?? screen
        for i in nodes[t].subtreeEnd..<nodes.count {
            let node = nodes[i]
            if let w = node.window, keyboardWindows.contains(w), !targetInKeyboard { continue }
            // Other runs of the same paragraph are laid out beside the target,
            // not over it — a line-wrapped sibling link's frame is the union
            // of its lines and can span the target's center. (A Text drawn
            // over a sibling Pressable is not a run of the target's text.)
            if let paragraph, node.parent == paragraph, Self.textRunTypes.contains(node.elementType) { continue }
            if isScrollIndicator(node) || isTapsmithHooksMarker(node) { continue }
            guard clippedFrame(of: i).contains(point) else { continue }
            if isInteractive(node) {
                cover = i
            } else if loading == nil, holdsProgressIndicator(i) {
                // The outermost such view: what the overlay is.
                loading = i
            } else if overlay == nil, isScreenWideOverlay(i, in: windowFrame) {
                overlay = i
            }
        }
        // iOS lists a view's children top to bottom, not in drawing order
        // (PILOT-1630): a see-through overlay laid over a screen's body from
        // above the body's top edge comes before the body, and so before the
        // target. One listed before the target is a cover only when XCUITest
        // says the target is not hittable, and only when it is shaped like an
        // overlay (`overlayListedBefore`): what is listed before the
        // target is usually drawn under it, and an unhittable read is weak
        // evidence (the hooks marker on Xcode 26.6, a cached target).
        if loading == nil, cover == nil, overlay == nil, !isHittable,
           let before = overlayListedBefore(t, at: point, window: windowFrame) {
            if before.loading { loading = before.index } else { overlay = before.index }
        }
        // The topmost of the two is in the way: a control painted after the
        // overlay (or inside it: its Cancel button) is named, else the overlay.
        // For a hittable text input the hit test is trusted unless a loading
        // or screen-wide overlay was found (it fools the hit test the same
        // way); then whichever is on top is named.
        if hittableInput, loading == nil, overlay == nil { return .clear(point: point, visible: visible) }
        if let cover, (loading ?? overlay).map({ cover > $0 }) ?? true { return .covered(by: describe(nodes[cover])) }
        if let loading { return .covered(by: "a loading overlay (\(describe(nodes[loading])))") }
        if let overlay { return .covered(by: "an overlay (\(describe(nodes[overlay])))") }
        return .clear(point: point, visible: visible)
    }

    // MARK: - The system status bar

    /// How a `.covered` verdict names the system status bar.
    static let statusBarName = "the status bar"

    /// Deepest the status bar reaches down the screen (points), for a screen
    /// where it has not been seen yet: 54 on an iPhone with a Dynamic Island,
    /// 24–32 on an iPad.
    static let maxStatusBarExtent: CGFloat = 70

    /// Which targets the status bar can be over, so where it is is worth
    /// reading (a SpringBoard snapshot) — kept by the agent across actions.
    /// Where the bar is drawn is fixed for a screen size (a strip along the
    /// top, the iPhone Duo's column at the right edge), so it is learned from
    /// the first read that finds the bar shown and kept, per screen size;
    /// until then, a target reaching into the top band may be under it.
    /// Whether the bar is shown changes at any time (an app hides it on one
    /// screen), so the caller reads that afresh whenever this says yes.
    struct StatusBarGate {
        private var learned: [String: CGRect] = [:]

        private static func key(_ screen: CGRect) -> String {
            "\(Int(screen.width.rounded()))x\(Int(screen.height.rounded()))"
        }

        /// Note what a read found on `screen`: nil (no bar shown, or
        /// SpringBoard unreadable) teaches nothing. A bar seen larger later
        /// (an in-call or recording banner) widens what is kept.
        mutating func learn(_ region: CGRect?, screen: CGRect) {
            guard let region, !region.isNull, region.width > 0, region.height > 0 else { return }
            let k = Self.key(screen)
            learned[k] = learned[k].map { $0.union(region) } ?? region
        }

        /// Whether the bar can be over a target at `frame`.
        func mayCover(_ frame: CGRect, screen: CGRect) -> Bool {
            let onScreen = frame.intersection(screen)
            guard !onScreen.isNull, onScreen.width > 0, onScreen.height > 0 else { return false }
            if let bar = learned[Self.key(screen)] {
                let under = onScreen.intersection(bar)
                return !under.isNull && under.width > 0 && under.height > 0
            }
            return onScreen.minY < screen.minY + OcclusionAnalyzer.maxStatusBarExtent
        }
    }

    static let progressTypes: Set<XCUIElement.ElementType> = [.activityIndicator, .progressIndicator]

    /// Whether node `i` holds a text below it.
    private func holdsText(_ i: Int) -> Bool {
        (i + 1..<nodes[i].subtreeEnd).contains { nodes[$0].elementType == .staticText }
    }

    /// Whether node `i` is a screen-wide overlay in a window of `window`'s
    /// frame (PILOT-1639): a named plain view spanning most of it. The caller
    /// has checked it is painted after the target and over the touch point.
    private func isScreenWideOverlay(_ i: Int, in window: CGRect) -> Bool {
        let node = nodes[i]
        guard node.elementType == .other, !(node.label.isEmpty && node.identifier.isEmpty) else { return false }
        let over = clippedFrame(of: i).intersection(window)
        return !over.isNull
            && over.width >= window.width * Self.overlayMinWidth
            && over.height >= window.height * Self.overlayMinHeight
    }

    /// Whether node `i` is a progress indicator or holds a visible one inside
    /// its frame (PILOT-979).
    private func holdsProgressIndicator(_ i: Int) -> Bool {
        let frame = clippedFrame(of: i)
        for j in i..<nodes[i].subtreeEnd where Self.progressTypes.contains(nodes[j].elementType) {
            let f = clippedFrame(of: j)
            if !f.isNull, f.width > 0, f.height > 0, f.intersects(frame) { return true }
        }
        return false
    }

    /// What a loading overlay listed before its target may hold: plain
    /// views, images, texts ("Loading…") and the progress indicator.
    static let overlayContentTypes = Set<XCUIElement.ElementType>([.other, .image, .staticText]).union(progressTypes)

    /// The outermost view listed before target `t` in its window, and not
    /// one of its ancestors, that is an overlay over `point`: it contains the
    /// point, holds nothing but plain views, images and texts, and is a
    /// loading overlay (is or holds a progress indicator; `loading` true) or
    /// a screen-wide overlay (`isScreenWideOverlay` in `window`, PILOT-1639:
    /// a React Native "Please wait" view laid over a whole screen is listed
    /// before the screen's header and body, which start below its top; it
    /// must hold a text, since a named backdrop or background listed before
    /// the content is drawn under it and holds none). A
    /// layer drawn under the target (a list with a "loading more" spinner
    /// under a sticky button, the screen behind a sheet) holds a list, a cell
    /// or a control. A window listed first is drawn under the target's. nil
    /// when there is none.
    private func overlayListedBefore(_ t: Int, at point: CGPoint, window windowFrame: CGRect) -> (index: Int, loading: Bool)? {
        let window = nodes[t].window
        var i = 0
        while i < t {
            let node = nodes[i]
            // An ancestor of the target holds it: look inside it.
            if node.subtreeEnd > t { i += 1; continue }
            // A layer in another window, or one holding a list, a cell or a
            // control, is drawn under the target, and so is everything in it
            // (a "loading more" row, the spinner on the screen behind a sheet).
            if node.window != window
                || !(i..<node.subtreeEnd).allSatisfy({ Self.overlayContentTypes.contains(nodes[$0].elementType) }) {
                i = node.subtreeEnd
                continue
            }
            if !isScrollIndicator(node), !isTapsmithHooksMarker(node), clippedFrame(of: i).contains(point) {
                if holdsProgressIndicator(i) { return (i, true) }
                // A text in it too ("Please wait"), or in its own label when
                // it is one accessible element: a backdrop or background
                // listed before the content is drawn under it, and holds none.
                if isScreenWideOverlay(i, in: windowFrame), holdsText(i) || !node.label.isEmpty { return (i, false) }
            }
            i += 1
        }
        return nil
    }

    /// The interactive control painted after the target that contains any of
    /// `points`, described — or nil. `analyze` checks covers only at the
    /// visible area's centre, which is where a tap lands; a gesture that
    /// touches down elsewhere in the area (a pinch's fingers, PILOT-825) checks
    /// its own points here. Skips what `analyze` skips: the keyboard's windows
    /// (it clips the area instead), scroll indicators and the hooks marker.
    /// nil too when the target cannot be placed in the tree, as there is then
    /// no telling what is painted after it.
    func interactiveCover(of target: Target, at points: [CGPoint]) -> String? {
        guard let t = locate(target) else { return nil }
        let keyboardWindows = self.keyboardWindows()
        let targetInKeyboard = isInKeyboard(t, keyboardWindows: keyboardWindows)
        for i in nodes[t].subtreeEnd..<nodes.count {
            let node = nodes[i]
            if let w = node.window, keyboardWindows.contains(w), !targetInKeyboard { continue }
            if isScrollIndicator(node) || isTapsmithHooksMarker(node) { continue }
            guard isInteractive(node) else { continue }
            let frame = clippedFrame(of: i)
            if points.contains(where: { frame.contains($0) }) { return describe(node) }
        }
        return nil
    }

    // MARK: - Target lookup

    /// The target's index in `nodes`: the deepest node whose frame matches
    /// and whose type/label/identifier match where known. Deepest, because
    /// React Native often wraps an element in a same-frame, same-label parent
    /// — picking the parent would count the target itself as painted after.
    /// A frame matches as the snapshot reported it (a live read) or as placed
    /// (a find-time frame, which `CellFrames` placed the same way).
    func locate(_ target: Target) -> Int? {
        var match: Int?
        for (i, node) in nodes.enumerated() {
            guard Self.framesMatch(node.frame, target.frame) || Self.framesMatch(snapshotFrames[i], target.frame)
            else { continue }
            if let t = target.elementType, node.elementType != t { continue }
            if let l = target.label, node.label != l { continue }
            if let id = target.identifier, node.identifier != id { continue }
            match = i
        }
        return match
    }

    private func isSelfOrAncestor(_ i: Int, of target: Int?, targetFrame: CGRect) -> Bool {
        if let t = target { return i <= t && nodes[i].subtreeEnd > t }
        // Unknown place in the tree: a bar that fully contains the target
        // (a back button, a tab) is taken to be its ancestor.
        return nodes[i].frame.contains(targetFrame)
    }

    /// Whether bar `i` is drawn over the target. A bar is drawn over the
    /// content of its own container (scroll content passes under a nav bar
    /// even though the bar comes first in the tree), and over anything
    /// painted after it — but not over a sheet or modal presented on top of
    /// the screen it belongs to, which is painted after the bar's container.
    private func barCovers(_ i: Int, target: Int?) -> Bool {
        // Unknown place in the tree: assume it does.
        guard let t = target else { return true }
        if i >= nodes[t].subtreeEnd { return true }
        // A window or the application "contains" everything in it, including
        // a sheet presented over the bar's screen — that is not the bar's own
        // content.
        guard let container = nodes[i].parent,
              nodes[container].elementType != .window,
              nodes[container].elementType != .application else { return false }
        return container < t && nodes[container].subtreeEnd > t
    }

    /// Whether node `i` is the host of a bar rather than a bar: iOS 27's
    /// container-sized `Toolbar`, laid over the content of every navigation
    /// container (`BarHost.isHost` has the rule, PILOT-1207). Clipping by its
    /// frame would call everything in the container covered. What a host
    /// holds still covers what it is drawn over, as an interactive control
    /// painted after the target. (`KeyboardDismissPlanner` treats a host as
    /// plain for the same reason.)
    func isBarHost(_ i: Int) -> Bool {
        let nodes = self.nodes
        // Its ancestry, innermost first: each ancestor's frame and the frames
        // of the children it holds besides the one on the way down.
        let levels = sequence(first: i) { nodes[$0].parent }.lazy.compactMap { child -> BarHost.Level? in
            guard let p = nodes[child].parent else { return nil }
            let siblings = sequence(first: p + 1) { nodes[$0].subtreeEnd }
                .prefix { $0 < nodes[p].subtreeEnd }
                .filter { $0 != child }
                .map { nodes[$0].frame }
            return (nodes[p].frame, siblings)
        }
        return BarHost.isHost(elementType: nodes[i].elementType, frame: nodes[i].frame, levels: levels)
    }

    // MARK: - Plain bars over a list (PILOT-1424)

    /// The lists a plain bar is laid over. Not a web view: its page lays out
    /// its own bars, and they are its content.
    static let barListTypes: Set<XCUIElement.ElementType> = [.scrollView, .table, .collectionView]

    /// Ends the name of a plain bar in a `.covered` verdict, which the
    /// "covered by" message follows with how to get the element out from
    /// under it (the Android agent words it the same).
    static let plainBarSuffix = ", a bar laid over its list"

    /// Least height (points) of a list's view a bar may leave: a "bar" that
    /// would leave less is the list's content, not over it. The SDK's
    /// scrollIntoView() trims with the same bound.
    static let minListView: CGFloat = 48

    /// The part of list `list` no plain bar covers, and the bars cut off it —
    /// nil when none is. A plain bar is drawn over the list (after it in the
    /// tree, in its window), outside it, across its bottom or top edge, at
    /// least half its width, at most a third of its height, and with
    /// something named in it: the shape the SDK's scrollIntoView() trims off
    /// a list's view (PILOT-1370). A bar over the top may also be listed
    /// before the list (iOS lists views top to bottom). UIKit bars clip the
    /// target already, and a nameless view (a `pointerEvents="none"` fade)
    /// is never named. Trimmed
    /// until nothing more trims it: a bar stacked on another (a mini player
    /// above a tab bar) reaches the edge only once the outer one is cut off.
    func plainBarsOver(_ list: Int) -> (view: CGRect, bars: [Int])? {
        let frame = clippedFrame(of: list)
        guard !frame.isNull, frame.width > 0, frame.height > 0 else { return nil }
        let window = nodes[list].window
        var candidates: [Int] = []
        for i in nodes.indices where i >= nodes[list].subtreeEnd || nodes[i].subtreeEnd <= list {
            let node = nodes[i]
            guard node.window == window, !Self.barTypes.contains(node.elementType),
                  !isScrollIndicator(node), !isTapsmithHooksMarker(node) else { continue }
            let f = clippedFrame(of: i)
            // iOS lists views top to bottom, not in drawing order: a header
            // laid over the list's top comes before it. Only a bar over the
            // top half is taken from before the list; the target being
            // unhittable is the evidence that it is drawn on top.
            if i < list, f.midY >= frame.midY { continue }
            let across = f.intersection(frame)
            guard !across.isNull, f.height * 3 <= frame.height, across.width * 2 >= frame.width,
                  namedInside(i) != nil else { continue }
            candidates.append(i)
        }
        guard !candidates.isEmpty else { return nil }
        let middle = frame.midY
        var r = frame
        var cut: [Int] = []
        for _ in 0...candidates.count {
            let before = r
            for i in candidates {
                let b = clippedFrame(of: i)
                let across = b.intersection(r)
                if across.isNull || across.width * 2 < frame.width { continue }
                if b.minY > middle, b.maxY >= r.maxY - b.height {
                    if b.minY - r.minY >= Self.minListView, b.minY < r.maxY {
                        r = CGRect(x: r.minX, y: r.minY, width: r.width, height: b.minY - r.minY)
                        cut.append(i)
                    }
                } else if b.maxY < middle, b.minY <= r.minY + b.height {
                    if r.maxY - b.maxY >= Self.minListView, b.maxY > r.minY {
                        r = CGRect(x: r.minX, y: b.maxY, width: r.width, height: r.maxY - b.maxY)
                        cut.append(i)
                    }
                }
            }
            if r == before { break }
        }
        return cut.isEmpty ? nil : (r, cut)
    }

    /// The first node in `i`'s subtree (itself first) with a label or an
    /// identifier, leaving out the hooks marker; nil when there is none.
    private func namedInside(_ i: Int) -> Int? {
        (i..<nodes[i].subtreeEnd).first { j in
            !isTapsmithHooksMarker(nodes[j]) && (!nodes[j].label.isEmpty || !nodes[j].identifier.isEmpty)
        }
    }

    /// A plain bar named for a "covered by" message: by its own label or
    /// identifier, else by what it holds.
    private func describeBar(_ i: Int) -> String {
        guard let named = namedInside(i) else { return describe(nodes[i]) }
        return named == i ? describe(nodes[i]) : "a bar holding \(describe(nodes[named]))"
    }

    // MARK: - Keyboard

    /// Top-level windows that host the software keyboard: windows other than
    /// the app's first (main) window holding a `.keyboard` node or the remote
    /// input view (`inputView`, observed on iOS 26 in a separate window from
    /// the keys). The main window never counts, even if a runtime puts the
    /// keyboard in it: that would make every app element "part of the
    /// keyboard" (and an app view could carry the same testID).
    func keyboardWindows() -> Set<Int> {
        let mainWindow = nodes.first(where: { $0.window != nil })?.window
        var windows = Set<Int>()
        for node in nodes {
            guard let w = node.window, w != mainWindow else { continue }
            if isKeyboardRoot(node) { windows.insert(w) }
        }
        return windows
    }

    private func isKeyboardRoot(_ node: Node) -> Bool {
        node.elementType == .keyboard || node.identifier == "inputView"
    }

    /// Whether node `t` is part of the keyboard itself (a key, the predictive
    /// bar): in a keyboard window, or inside the `.keyboard` subtree wherever
    /// it lives.
    private func isInKeyboard(_ t: Int, keyboardWindows: Set<Int>) -> Bool {
        if let w = nodes[t].window, keyboardWindows.contains(w) { return true }
        return ancestors(of: t).contains { nodes[$0].elementType == .keyboard }
    }

    /// The screen area the keyboard covers, or nil when no keyboard is up.
    func keyboardRegion(keyboardWindows: Set<Int>) -> CGRect? {
        guard let keyboard = nodes.first(where: {
            $0.elementType == .keyboard && $0.frame.width > 0 && $0.frame.height > 0
        })?.frame else { return nil }

        var top = keyboard.minY
        // How wide the keyboard's own UI is: in landscape on an iPhone the
        // keys sit inset between the safe areas (83% of the screen), but the
        // keyboard's background, with its Emoji and Dictate keys, spans the
        // screen.
        var left = keyboard.minX
        var right = keyboard.maxX
        for node in nodes {
            guard let w = node.window, keyboardWindows.contains(w) else { continue }
            let f = node.frame
            // Skip full-window hosts and off-screen scrollers (a node at
            // y = -71 with height 1244 lives in the iOS 26 keyboard window).
            guard f.width > 0, f.height > 0,
                  f.minY >= screen.minY, f.maxY <= screen.maxY + 1,
                  f.height <= screen.height * 0.75,
                  f.maxX > keyboard.minX, f.minX < keyboard.maxX,
                  f.maxY > keyboard.minY else { continue }
            top = min(top, f.minY)
            left = min(left, f.minX)
            right = max(right, f.maxX)
        }

        // Docked: near the bottom and (nearly) full width. A hardware
        // keyboard's small assistant bar near the bottom is neither, and
        // covers only its own frame.
        if keyboard.maxY >= screen.maxY - Self.dockedKeyboardSlack,
           right - left >= screen.width * 0.9 {
            return CGRect(x: screen.minX, y: top, width: screen.width, height: screen.maxY - top)
        }
        return CGRect(x: keyboard.minX, y: top, width: keyboard.width, height: keyboard.maxY - top)
    }

    // MARK: - Keyboard first (PILOT-622)

    /// What a touch on an element should do about the software keyboard.
    enum KeyboardFirst: Equatable {
        /// No keyboard on screen.
        case noKeyboard
        /// Touch the element with the keyboard up.
        case touchAsIs
        /// Put the keyboard away first: the touch would only close it.
        case putKeyboardAway
    }

    /// What a React Native ScrollView or FlatList shows up as. Native tables
    /// and collection views do not eat a touch to close the keyboard (and
    /// their rows may be suggestions that only show while it is up), and a
    /// web view's page sees the touch whatever the keyboard.
    static let keyboardEatingScrollerTypes: Set<XCUIElement.ElementType> = [.scrollView]
    static let textInputTypes: Set<XCUIElement.ElementType> = [.textField, .secureTextField, .searchField, .textView]

    /// Whether a touch on `target` would be spent on closing the keyboard.
    /// A React Native ScrollView with the default
    /// `keyboardShouldPersistTaps="never"` closes the keyboard on the first
    /// touch after typing and gives the touch to nothing else — so when the
    /// keyboard is up and the target sits in a scroll view, the keyboard goes
    /// first. A text input is touched as is (focus moves, keyboard and all),
    /// and so is a key of the keyboard and anything not found in the tree.
    func keyboardFirst(_ target: Target) -> KeyboardFirst {
        let windows = keyboardWindows()
        // Any keyboard element with an on-screen part: a stale one left off
        // screen by a keyboard-type switch can come before the real one.
        let keyboardOnScreen = nodes.contains {
            $0.elementType == .keyboard && !$0.frame.intersection(screen).isEmpty
        }
        guard keyboardOnScreen else { return .noKeyboard }
        if let type = target.elementType, Self.textInputTypes.contains(type) { return .touchAsIs }
        guard let t = locate(target) else { return .touchAsIs }
        if Self.textInputTypes.contains(nodes[t].elementType) || isInKeyboard(t, keyboardWindows: windows) {
            return .touchAsIs
        }
        // Web content handles its own touches, even inside a scroll view.
        let up = ancestors(of: t)
        if up.contains(where: { nodes[$0].elementType == .webView }) { return .touchAsIs }
        // Part of a text input (its clear button): React Native leaves the
        // keyboard up for a touch on the input, and blurring would hide it.
        if up.contains(where: { Self.textInputTypes.contains(nodes[$0].elementType) }) { return .touchAsIs }
        let inScrollView = up.contains { Self.keyboardEatingScrollerTypes.contains(nodes[$0].elementType) }
        return inScrollView ? .putKeyboardAway : .touchAsIs
    }

    // MARK: - Helpers

    static let barTypes: Set<XCUIElement.ElementType> = [.navigationBar, .tabBar, .toolbar]
    static let scrollerTypes: Set<XCUIElement.ElementType> = [.scrollView, .table, .collectionView, .webView]
    static let textRunTypes: Set<XCUIElement.ElementType> = [.staticText, .link]

    /// A node's frame clipped to its scroll viewports: content scrolled past a
    /// scroll view's edge keeps its full frame in the snapshot but is not
    /// drawn there.
    private func clippedFrame(of i: Int) -> CGRect {
        var frame = nodes[i].frame
        for a in ancestors(of: i) where Self.scrollerTypes.contains(nodes[a].elementType) {
            frame = frame.intersection(nodes[a].frame)
        }
        return frame
    }

    func ancestors(of i: Int) -> [Int] {
        var result: [Int] = []
        var p = nodes[i].parent
        while let a = p {
            result.append(a)
            p = nodes[a].parent
        }
        return result
    }

    /// The types of the elements the target sits in, innermost first (an
    /// alert, a segmented control: `TapTiming` holds a touch inside some of
    /// them longer). Empty when the target cannot be located in the tree.
    func ancestorTypes(of target: Target) -> [XCUIElement.ElementType] {
        guard let t = locate(target) else { return [] }
        return ancestors(of: t).map { nodes[$0].elementType }
    }

    /// The frames of the texts in the tree whose label or identifier is
    /// `text`, shown or not, as the snapshot reported them.
    func textFrames(_ text: String) -> [CGRect] {
        nodes.indices.filter { isText($0, text) }.map { snapshotFrames[$0] }
    }

    /// A dropdown option's text as the tree shows it (`optionText`).
    enum OptionText: Equatable {
        /// Touch it at `point`, the uncovered point `analyze` picked; it sits
        /// in elements of `ancestorTypes` (for `TapTiming`).
        case touchable(point: CGPoint, ancestorTypes: [XCUIElement.ElementType])
        /// In the tree, but no copy can be touched where it is: below the fold
        /// of its list, or covered.
        case present
        /// Not in the tree.
        case absent
    }

    /// Where to touch the dropdown option whose text (label or identifier)
    /// is `text`: the first copy in the tree that `analyze` finds uncovered,
    /// touched at the point it picked (clear of the keyboard and bars).
    /// Copies at the frames in `excluding` are left out: what showed the text
    /// before the dropdown opened (its trigger, the screen behind). The first
    /// of the rest, not the last: an inline dropdown's options come right
    /// after its trigger, ahead of the content they push down (where the same
    /// text, moved, is no longer at an excluded frame), and a popup's options
    /// are then the only copies left.
    func optionText(_ text: String, excluding: [CGRect] = []) -> OptionText {
        var present = false
        for i in nodes.indices where isText(i, text) {
            if excluding.contains(where: { Self.framesMatch($0, snapshotFrames[i]) }) { continue }
            present = true
            let node = nodes[i]
            let target = Target(frame: snapshotFrames[i], elementType: node.elementType, label: node.label,
                                identifier: node.identifier)
            if let point = touchPoint(target) {
                return .touchable(point: point, ancestorTypes: ancestors(of: i).map { nodes[$0].elementType })
            }
        }
        return present ? .present : .absent
    }

    /// The uncovered point `analyze` picks on a target XCUITest has not
    /// vouched for, or nil when it is off screen, covered or not found.
    func touchPoint(_ target: Target) -> CGPoint? {
        guard case .clear(let point, _) = analyze(target, isHittable: false) else { return nil }
        return point
    }

    private func isText(_ i: Int, _ text: String) -> Bool {
        nodes[i].elementType == .staticText && (nodes[i].label == text || nodes[i].identifier == text)
    }

    /// `@tapsmith/react-native`'s test hooks marker: a screen-sized
    /// transparent text in a `pointerEvents="none"` wrapper, painted after all
    /// content (versions before PILOT-830 also drew a small visible copy in a
    /// corner). It exists to be seen in the hierarchy and takes no touches —
    /// but on Xcode 26.6 it makes XCUITest call every element under it
    /// unhittable, and as a labeled text over every point it would otherwise
    /// be named the cover of all of them.
    func isTapsmithHooksMarker(_ node: Node) -> Bool {
        node.elementType == .staticText
            && (node.identifier == "tapsmith-hooks" || NonAppElements.isHooksMarker(node.label))
    }

    /// A scroll view's indicator ("Vertical scroll bar, 2 pages"): drawn over
    /// the content's edge, but it never takes touches.
    private func isScrollIndicator(_ node: Node) -> Bool {
        guard node.elementType == .other,
              let p = node.parent, Self.scrollerTypes.contains(nodes[p].elementType) else { return false }
        return node.label.lowercased().contains("scroll bar")
    }

    /// Controls and presented containers: what, drawn over the target, would
    /// take the touch. Measured on Xcode 26.6 (CI), XCUITest's hit test is
    /// fooled by `pointerEvents="none"` views (a testID'd overlay, the test
    /// hooks marker) just like the snapshot is, so "unhittable" is no
    /// evidence that a plain view, a text, or an image over the point is a
    /// real cover — only an interactive control is. A non-interactive view
    /// that does intercept touches (an unlabeled backdrop) still gets the old
    /// coordinate fallback; telling those apart needs an accessibility hit
    /// test (PILOT-364).
    static let interactiveTypes: Set<XCUIElement.ElementType> = [
        .button, .link, .textField, .secureTextField, .textView, .searchField,
        .switch, .toggle, .slider, .stepper, .segmentedControl, .picker, .pickerWheel,
        .cell, .checkBox, .radioButton, .menuItem, .menuButton, .popUpButton,
        .tab, .alert, .sheet, .dialog, .popover,
    ]

    private func isInteractive(_ node: Node) -> Bool {
        Self.interactiveTypes.contains(node.elementType)
    }

    func describe(_ node: Node) -> String {
        let kind: String
        switch node.elementType {
        case .navigationBar: kind = "navigation bar"
        case .tabBar: kind = "tab bar"
        case .toolbar: kind = "toolbar"
        case .other: kind = "element"
        default: kind = RoleMapping.elementTypeToRole[node.elementType] ?? "element"
        }
        let name = node.label.isEmpty ? node.identifier : node.label
        return name.isEmpty ? kind : "\(kind) \"\(name)\""
    }

    /// Frames from a live element read and from a snapshot can differ by
    /// sub-point rounding.
    static func framesMatch(_ a: CGRect, _ b: CGRect, tolerance: CGFloat = 1) -> Bool {
        abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance
            && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
    }

    /// The largest axis-aligned piece of `rect` left after removing `cut`
    /// (`rect` itself when they don't overlap; null when nothing is left).
    static func subtract(_ cut: CGRect, from rect: CGRect) -> CGRect {
        let overlap = rect.intersection(cut)
        guard !overlap.isNull, overlap.width > 0, overlap.height > 0 else { return rect }
        let pieces = [
            CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: overlap.minY - rect.minY),
            CGRect(x: rect.minX, y: overlap.maxY, width: rect.width, height: rect.maxY - overlap.maxY),
            CGRect(x: rect.minX, y: rect.minY, width: overlap.minX - rect.minX, height: rect.height),
            CGRect(x: overlap.maxX, y: rect.minY, width: rect.maxX - overlap.maxX, height: rect.height),
        ].filter { $0.width > 0 && $0.height > 0 }
        return pieces.max { $0.width * $0.height < $1.width * $1.height } ?? .null
    }
}
