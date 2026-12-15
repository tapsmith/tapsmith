import SwiftUI

// ─── Login ───

struct LoginView: View {
    @State private var email = ""
    @State private var password = ""
    @State private var message = ""

    var body: some View {
        Form {
            TextField("Email", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            SecureField("Password", text: $password)
            Button("Sign In") {
                message = password == "secret" ? "Welcome, \(email)" : "Invalid credentials"
            }
            .disabled(email.isEmpty || password.isEmpty)
            if !message.isEmpty {
                Text(message)
            }
        }
        .navigationTitle("Login Form")
    }
}

// ─── Toggles ───

struct TogglesView: View {
    @State private var darkMode = false
    @State private var notifications = true
    @State private var size = "Medium"
    @State private var quantity = 1
    @State private var volume = 50.0

    var body: some View {
        Form {
            Section("Switches") {
                Toggle("Dark Mode", isOn: $darkMode)
                Toggle("Notifications", isOn: $notifications)
            }
            Section("Size") {
                Picker("Size", selection: $size) {
                    ForEach(["Small", "Medium", "Large"], id: \.self) { Text($0) }
                }
                .pickerStyle(.segmented)
                Text("Selected size: \(size)")
            }
            Section("Quantity") {
                Stepper("Quantity: \(quantity)", value: $quantity, in: 0...10)
            }
            Section("Volume") {
                Slider(value: $volume, in: 0...100) { Text("Volume") }
                Text("Volume: \(Int(volume))")
            }
        }
        .navigationTitle("Toggles")
    }
}

// ─── List ───

struct ItemListView: View {
    @State private var items = (1...100).map { "Item \($0)" }
    @State private var query = ""

    var body: some View {
        List {
            ForEach(items.filter { query.isEmpty || $0 == query }, id: \.self) { item in
                NavigationLink(item) {
                    Text("Detail for \(item)").navigationTitle(item)
                }
            }
            .onDelete { items.remove(atOffsets: $0) }
        }
        // A search field moves up and narrows when it takes focus.
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search items")
        .navigationTitle("List")
    }
}

// ─── Dialogs ───

struct DialogsView: View {
    @State private var showAlert = false
    @State private var showConfirm = false
    @State private var showSheet = false
    @State private var result = "None"

    var body: some View {
        VStack(spacing: 20) {
            Button("Show Alert") { showAlert = true }
            Button("Show Confirmation") { showConfirm = true }
            Button("Show Sheet") { showSheet = true }
            Menu("Actions") {
                Button("Rename") { result = "Renamed" }
                Button("Duplicate") { result = "Duplicated" }
            }
            Text("Result: \(result)")
        }
        .navigationTitle("Dialogs")
        .alert("Delete file?", isPresented: $showAlert) {
            Button("Delete", role: .destructive) { result = "Deleted" }
            Button("Cancel", role: .cancel) { result = "Cancelled" }
        } message: {
            Text("This cannot be undone.")
        }
        .confirmationDialog("Share photo", isPresented: $showConfirm, titleVisibility: .visible) {
            Button("Copy Link") { result = "Copied" }
            Button("Cancel", role: .cancel) { result = "Dismissed" }
        }
        .sheet(isPresented: $showSheet) {
            NavigationStack {
                Text("Sheet content")
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { result = "Sheet closed"; showSheet = false }
                        }
                    }
                    .navigationTitle("Sheet")
            }
        }
    }
}

// ─── Scroll ───

struct ScrollScreenView: View {
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                ForEach(1...60, id: \.self) { i in
                    Text("Row \(i)").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }
                Text("End of content").accessibilityIdentifier("scroll-end")
            }
            .padding()
        }
        .navigationTitle("Scroll")
    }
}

// ─── Keyboard ───

struct KeyboardView: View {
    @State private var name = ""
    @State private var submitted = ""
    @State private var notes = ""
    @State private var untappable = ""

    var body: some View {
        Form {
            TextField("Your name", text: $name)
                .submitLabel(.done)
                .onSubmit { submitted = name }
            Text(submitted.isEmpty ? "Nothing submitted" : "Submitted: \(submitted)")
            TextEditor(text: $notes)
                .frame(height: 100)
                .accessibilityIdentifier("notes")
            Button("Save Notes") { submitted = "notes (\(notes.count) chars)" }
            // An editable field that touches never reach: a tap to focus it
            // focuses nothing (PILOT-829's failure, made certain).
            TextField("Not tappable", text: $untappable)
                .allowsHitTesting(false)
        }
        .navigationTitle("Keyboard")
    }
}

// ─── Tabs ───

struct TabsView: View {
    var body: some View {
        TabView {
            Text("Feed tab content")
                .tabItem { Label("Feed", systemImage: "house") }
            Text("Search tab content")
                .tabItem { Label("Search", systemImage: "magnifyingglass") }
            Text("Profile tab content")
                .tabItem { Label("Profile", systemImage: "person") }
        }
        .navigationTitle("Tabs")
    }
}

// ─── Sidebar-adaptable tabs (iOS 18+) ───

// iPadOS 26+ draws this TabView as the floating tab bar with a sidebar
// toggle beside the tabs; one tab carries a badge.
struct SidebarTabsView: View {
    var body: some View {
        if #available(iOS 18.0, *) {
            TabView {
                Tab("Inbox", systemImage: "tray") { Text("Inbox tab content") }
                    .badge(3)
                Tab("Drafts", systemImage: "doc") { Text("Drafts tab content") }
                Tab("Sent", systemImage: "paperplane") { Text("Sent tab content") }
                Tab(role: .search) { Text("Search tab content") }
            }
            .tabViewStyle(.sidebarAdaptable)
            .navigationTitle("Sidebar Tabs")
        } else {
            Text("Needs iOS 18").navigationTitle("Sidebar Tabs")
        }
    }
}

// ─── Gestures ───

struct GesturesView: View {
    @State private var status = "Waiting"
    @State private var offset = CGSize.zero

    var body: some View {
        VStack(spacing: 24) {
            Text("Status: \(status)")
            Text("Long press me")
                .padding()
                .background(.blue.opacity(0.2))
                .onLongPressGesture(minimumDuration: 0.8) { status = "Long pressed" }
                .accessibilityAddTraits(.isButton)
            Text("Double tap me")
                .padding()
                .background(.green.opacity(0.2))
                .onTapGesture(count: 2) { status = "Double tapped" }
                .accessibilityAddTraits(.isButton)
            RoundedRectangle(cornerRadius: 12)
                .fill(.orange.opacity(0.3))
                .frame(height: 160)
                .overlay(Text("Swipe area"))
                .gesture(DragGesture(minimumDistance: 30).onEnded { value in
                    status = value.translation.width < 0 ? "Swiped left" : "Swiped right"
                })
                .accessibilityIdentifier("swipe-area")
            // PILOT-825: reports the direction a pinch moved the scale in.
            RoundedRectangle(cornerRadius: 12)
                .fill(.purple.opacity(0.3))
                .frame(height: 200)
                .overlay(Text("Pinch area"))
                .gesture(MagnifyGesture().onEnded { value in
                    status = value.magnification < 1 ? "Pinched in" : "Pinched out"
                })
                .accessibilityIdentifier("pinch-area")
        }
        .padding()
        .navigationTitle("Gestures")
    }
}

// ─── Slow load ───

struct SlowLoadView: View {
    @State private var loaded = false

    var body: some View {
        Group {
            if loaded {
                Text("Loaded content")
            } else {
                ProgressView("Loading…")
            }
        }
        .task {
            try? await Task.sleep(for: .seconds(3))
            loaded = true
        }
        .navigationTitle("Slow Load")
    }
}

// ─── Accessibility ───

struct AccessibilityView: View {
    @State private var count = 0

    var body: some View {
        VStack(spacing: 16) {
            Text("Section Heading").font(.title2).accessibilityAddTraits(.isHeader)
            Image(systemName: "star.fill")
                .accessibilityLabel("Favourite star")
            Button {
                count += 1
            } label: {
                Image(systemName: "plus.circle")
            }
            .accessibilityLabel("Increment")
            .accessibilityIdentifier("increment-button")
            Text("Count: \(count)")
            Button("Disabled Action") {}.disabled(true)
            Link("Tapsmith website", destination: URL(string: "https://example.com")!)
            Text("Hidden from accessibility").accessibilityHidden(true)
            Text("Hint target")
                .accessibilityHint("Shows extra details")
        }
        .padding()
        .navigationTitle("Accessibility")
    }
}

// ─── Toolbar ───

/// A real bottom toolbar over a list that scrolls under it (PILOT-1207): its
/// buttons take touches, and a row behind it is covered. iOS 27 also adds a
/// full-window, empty "Toolbar" node to every app window, which must not.
struct ToolbarScreenView: View {
    @State private var status = "None"

    var body: some View {
        List {
            Text("Last action: \(status)")
            ForEach(1...40, id: \.self) { i in
                Button("Row \(i)") { status = "Row \(i)" }
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .bottomBar) {
                Button("Archive") { status = "Archive" }
                Spacer()
                Button("Compose") { status = "Compose" }
            }
        }
        .navigationTitle("Toolbar")
    }
}

// ─── Back key ───

/// Stacks for `pressKey("back")` (PILOT-1225), each presented full screen so
/// its root has no back button of its own. Both roots put an Edit button
/// where a back button would be, the first bar button on the screen: the
/// back key must refuse there, not tap it.
struct BackKeyView: View {
    @State private var showSwiftUIStack = false
    @State private var showUIKitStack = false

    var body: some View {
        VStack(spacing: 20) {
            Button("Open SwiftUI Stack") { showSwiftUIStack = true }
            Button("Open UIKit Stack") { showUIKitStack = true }
        }
        .navigationTitle("Back Key")
        .fullScreenCover(isPresented: $showSwiftUIStack) {
            BackKeySwiftUIStack { showSwiftUIStack = false }
        }
        .fullScreenCover(isPresented: $showUIKitStack) {
            UIKitBackKeyStack { showUIKitStack = false }.ignoresSafeArea()
        }
    }
}

private struct BackKeySwiftUIStack: View {
    let close: () -> Void
    @State private var items = ["Alpha", "Beta"]

    var body: some View {
        NavigationStack {
            List {
                NavigationLink("Open SwiftUI Detail") {
                    Text("SwiftUI detail content").navigationTitle("SwiftUI Detail")
                }
                ForEach(items, id: \.self) { Text($0) }
                    .onDelete { items.remove(atOffsets: $0) }
            }
            .navigationTitle("SwiftUI Root")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { EditButton() }
                ToolbarItem(placement: .topBarTrailing) { Button("Close", action: close) }
            }
        }
    }
}

// ─── Pickers ───

/// Date and menu pickers (PILOT-1590): a compact DatePicker shows its date on
/// a button labelled "Date Picker", its caption a text beside it. Dates are
/// fixed, in UTC and en_GB, so the tests can name them on any simulator.
struct PickersView: View {
    private static let utc = TimeZone(identifier: "UTC")!
    private static let locale = Locale(identifier: "en_GB")
    private static func date(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 0, _ minute: Int = 0) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = utc
        return calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
    }

    @State private var due = date(2027, 1, 15, 9, 30)
    @State private var reminder = date(2027, 1, 15, 9, 30)
    @State private var start = date(2027, 3, 2)
    @State private var flavour = "Vanilla"

    var body: some View {
        Form {
            DatePicker("Due", selection: $due, displayedComponents: .date)
            DatePicker("Reminder", selection: $reminder)
            Picker("Flavour", selection: $flavour) {
                ForEach(["Vanilla", "Chocolate", "Strawberry"], id: \.self) { Text($0) }
            }
            .pickerStyle(.menu)
            Text("Chosen: \(due.formatted(Date.FormatStyle(date: .long, time: .omitted, locale: Self.locale, timeZone: Self.utc))), \(flavour)")
            Section("Outside a row") {
                VStack {
                    DatePicker("Start", selection: $start, displayedComponents: .date)
                    DatePicker("Hidden caption", selection: $start, displayedComponents: .date)
                        .labelsHidden()
                }
            }
        }
        .environment(\.locale, Self.locale)
        .environment(\.timeZone, Self.utc)
        .navigationTitle("Pickers")
    }
}

// ─── Prefilled fields ───

/// Values the prefilled screens start with: each is wider than its field
/// (or, for the notes, several lines), so a tap to focus one puts the caret
/// mid-text, and type() must still add the typed text at the end (PILOT-1653).
enum Prefilled {
    static let email = "someone.with.a.long.address+tag@example-domain.co.uk"
    static let card = "4000123456789010400012345678901040001234567890"
    static let notes = "line one is here\nline two is a bit longer than one\nline three ends it all now"
    static let secret = "hunter2"

    /// A multi-line value on one line, each break shown as "|".
    static func oneLine(_ text: String) -> String { text.replacingOccurrences(of: "\n", with: "|") }
}

struct PrefilledView: View {
    @State private var email = Prefilled.email
    @State private var card = Prefilled.card
    @State private var notes = Prefilled.notes
    @State private var secret = Prefilled.secret

    var body: some View {
        Form {
            TextField("Long email", text: $email)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Text("Email: \(email)")
            TextField("Card number", text: $card)
                .keyboardType(.numberPad)
            Text("Card: \(card)")
            TextEditor(text: $notes)
                .frame(height: 100)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("prefilled-notes")
            Text("Notes: \(Prefilled.oneLine(notes))")
            SecureField("PIN", text: $secret)
            Text("Secret length: \(secret.count)")
        }
        .navigationTitle("Prefilled Fields")
    }
}
