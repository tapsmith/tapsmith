import SwiftUI
import UIKit

// UIKit counterparts of the SwiftUI screens. Each is a plain view controller
// hosted through UIViewControllerRepresentable, so its accessibility tree is
// the one a UIKit app produces (a hosted controller isn't re-described by
// SwiftUI).

struct UIKitScreen<Controller: UIViewController>: UIViewControllerRepresentable {
    let make: () -> Controller
    func makeUIViewController(context: Context) -> Controller { make() }
    func updateUIViewController(_ controller: Controller, context: Context) {}
}

private func makeLabel(_ text: String) -> UILabel {
    let label = UILabel()
    label.text = text
    return label
}

private func makeStack(_ views: [UIView], axis: NSLayoutConstraint.Axis = .vertical) -> UIStackView {
    let stack = UIStackView(arrangedSubviews: views)
    stack.axis = axis
    stack.spacing = axis == .vertical ? 20 : 12
    stack.alignment = axis == .vertical ? .fill : .center
    return stack
}

private func pin(_ content: UIView, in view: UIView) {
    content.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(content)
    NSLayoutConstraint.activate([
        content.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
        content.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
        content.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
    ])
}

// ─── Controls ───

final class UIKitControlsViewController: UIViewController {
    private let wifiStatus = makeLabel("Wi-Fi: off")
    private let bluetoothStatus = makeLabel("Bluetooth: on")
    private let sizeStatus = makeLabel("Size: Medium")
    private let countLabel = makeLabel("Count: 0")
    private let submitStatus = makeLabel("Not submitted")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        // Labelled switch: the accessible pattern.
        let wifi = UISwitch()
        wifi.accessibilityLabel = "Wi-Fi"
        wifi.addAction(UIAction { [weak self] action in
            self?.wifiStatus.text = "Wi-Fi: \((action.sender as! UISwitch).isOn ? "on" : "off")"
        }, for: .valueChanged)

        // Unlabelled switch beside a label: the common pattern in UIKit apps.
        let bluetooth = UISwitch()
        bluetooth.isOn = true
        bluetooth.addAction(UIAction { [weak self] action in
            self?.bluetoothStatus.text = "Bluetooth: \((action.sender as! UISwitch).isOn ? "on" : "off")"
        }, for: .valueChanged)

        let size = UISegmentedControl(items: ["Small", "Medium", "Large"])
        size.selectedSegmentIndex = 1
        size.addAction(UIAction { [weak self] action in
            let control = action.sender as! UISegmentedControl
            self?.sizeStatus.text = "Size: \(control.titleForSegment(at: control.selectedSegmentIndex) ?? "")"
        }, for: .valueChanged)

        let stepper = UIStepper()
        stepper.accessibilityLabel = "Count"
        stepper.addAction(UIAction { [weak self] action in
            self?.countLabel.text = "Count: \(Int((action.sender as! UIStepper).value))"
        }, for: .valueChanged)

        var config = UIButton.Configuration.filled()
        config.title = "Submit"
        let submit = UIButton(configuration: config)
        submit.addAction(UIAction { [weak self] _ in self?.submitStatus.text = "Submitted" }, for: .touchUpInside)

        pin(makeStack([
            makeStack([makeLabel("Wi-Fi"), UIView(), wifi], axis: .horizontal),
            wifiStatus,
            makeStack([makeLabel("Bluetooth"), UIView(), bluetooth], axis: .horizontal),
            bluetoothStatus,
            size,
            sizeStatus,
            makeStack([countLabel, UIView(), stepper], axis: .horizontal),
            submit,
            submitStatus,
        ]), in: view)
    }
}

// ─── Table ───

final class UIKitTableViewController: UITableViewController {
    private var rows = (1...100).map { "Row \($0)" }
    private let selection = makeLabel("Nothing selected")

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "cell")
        selection.accessibilityIdentifier = "uikit-table-selection"
        selection.textAlignment = .center
        selection.frame = CGRect(x: 0, y: 0, width: 0, height: 44)
        tableView.tableHeaderView = selection
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "cell", for: indexPath)
        var content = cell.defaultContentConfiguration()
        content.text = rows[indexPath.row]
        cell.contentConfiguration = content
        // Every row a disclosure chevron, except a few with UIKit's other
        // accessories, keyed by text so a deleted row doesn't move them.
        cell.accessoryView = nil
        switch rows[indexPath.row] {
        case "Row 6": cell.accessoryType = .detailDisclosureButton
        case "Row 7": cell.accessoryType = .checkmark
        case "Row 8":
            // A custom accessory: a real button that is disabled.
            let buy = UIButton(type: .system)
            buy.setTitle("Buy", for: .normal)
            buy.isEnabled = false
            buy.sizeToFit()
            cell.accessoryView = buy
        case "Row 9":
            // A custom accessory drawn like UIKit's checkmark: an image-only
            // button, disabled (XCUITest labels it "selected").
            let done = UIButton(type: .system)
            done.setImage(UIImage(systemName: "checkmark"), for: .normal)
            done.isEnabled = false
            done.sizeToFit()
            cell.accessoryView = done
        case let text where Self.hasDetailButton(text):
            // Many rows with the same "More Info" detail button, to tell
            // which row's button a tap reached (PILOT-952).
            cell.accessoryType = .detailDisclosureButton
        default: cell.accessoryType = .disclosureIndicator
        }
        return cell
    }

    /// Rows 50 to 100 have a detail button.
    private static func hasDetailButton(_ text: String) -> Bool {
        guard let n = Int(text.dropFirst("Row ".count)) else { return false }
        return n >= 50
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        selection.text = "Selected: \(rows[indexPath.row])"
    }

    override func tableView(_ tableView: UITableView, accessoryButtonTappedForRowWith indexPath: IndexPath) {
        selection.text = "Info: \(rows[indexPath.row])"
    }

    override func tableView(
        _ tableView: UITableView,
        trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath
    ) -> UISwipeActionsConfiguration? {
        let delete = UIContextualAction(style: .destructive, title: "Delete") { [weak self] _, _, done in
            self?.rows.remove(at: indexPath.row)
            tableView.deleteRows(at: [indexPath], with: .automatic)
            done(true)
        }
        return UISwipeActionsConfiguration(actions: [delete])
    }
}

// ─── Edit mode ───

/// A UIKit table in edit mode, as an authenticator app's account list: each
/// row an initial, a code and the account's name. UIKit labels the Remove
/// and Reorder controls it adds with the row's texts joined after a verb
/// ("Remove A, 981 195, Alpha (a@example.com)", PILOT-1374).
final class UIKitEditTableViewController: UITableViewController {
    private var accounts = ["Alpha (a@example.com)", "Bravo (b@example.com)", "Charlie (c@example.com)"]

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "account")
        setEditing(true, animated: false)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { accounts.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "account", for: indexPath)
        cell.contentView.subviews.forEach { $0.removeFromSuperview() }
        let account = accounts[indexPath.row]
        let initial = makeLabel(String(account.prefix(1)))
        let texts = makeStack([makeLabel("981 195"), makeLabel(account)])
        texts.spacing = 2
        let stack = makeStack([initial, texts], axis: .horizontal)
        stack.translatesAutoresizingMaskIntoConstraints = false
        cell.contentView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.bottomAnchor),
        ])
        return cell
    }

    override func tableView(
        _ tableView: UITableView,
        commit editingStyle: UITableViewCell.EditingStyle,
        forRowAt indexPath: IndexPath
    ) {
        guard editingStyle == .delete else { return }
        accounts.remove(at: indexPath.row)
        tableView.deleteRows(at: [indexPath], with: .automatic)
    }

    override func tableView(_ tableView: UITableView, moveRowAt from: IndexPath, to: IndexPath) {
        accounts.insert(accounts.remove(at: from.row), at: to.row)
    }
}

// ─── Settings ───

/// A UIKit settings screen: grouped rows whose switch is the cell's
/// accessory, as in the Settings app. The switch has no label of its own;
/// VoiceOver reads it with its row's text ("Wi-Fi, Join known networks,
/// switch button, on").
final class UIKitSettingsViewController: UITableViewController {
    private struct Row {
        let title: String
        var subtitle: String?
        var isOn: Bool
        /// The switch's own accessibilityLabel, which names it instead of the row.
        var switchLabel: String?
        /// Lay the title and switch out in the content view instead of using
        /// the cell's accessoryView.
        var inContentView = false
        /// Use the cell's (deprecated, still common) textLabel and
        /// detailTextLabel instead of a content configuration.
        var legacy = false
    }

    private var rows = [
        Row(title: "Airplane Mode", isOn: false),
        Row(title: "Wi-Fi", subtitle: "Join known networks", isOn: true),
        Row(title: "Bluetooth", isOn: true, switchLabel: "Bluetooth radio"),
        Row(title: "Sync Photos", isOn: false, inContentView: true),
        Row(title: "Cellular Data", isOn: true, legacy: true),
        Row(title: "Personal Hotspot", subtitle: "Off", isOn: false, legacy: true),
    ]
    private let status = makeLabel("Airplane Mode: off")

    init() { super.init(style: .insetGrouped) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "cell")
        status.accessibilityIdentifier = "uikit-settings-status"
        status.textAlignment = .center
        status.frame = CGRect(x: 0, y: 0, width: 0, height: 44)
        tableView.tableHeaderView = status
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? rows.count : 1
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.section == 0, rows[indexPath.row].legacy {
            let row = rows[indexPath.row]
            let cell = UITableViewCell(style: row.subtitle == nil ? .default : .subtitle, reuseIdentifier: nil)
            cell.textLabel?.text = row.title
            cell.detailTextLabel?.text = row.subtitle
            cell.selectionStyle = .none
            cell.accessoryView = makeSwitch(for: row, at: indexPath)
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "cell", for: indexPath)
        cell.contentView.subviews.filter { $0.tag == 1 }.forEach { $0.removeFromSuperview() }
        cell.accessoryView = nil
        cell.accessoryType = .none
        guard indexPath.section == 0 else {
            // A plain row with no control: nothing for a switch to be named by.
            var content = cell.defaultContentConfiguration()
            content.text = "About"
            cell.contentConfiguration = content
            cell.accessoryType = .disclosureIndicator
            return cell
        }
        let row = rows[indexPath.row]
        cell.selectionStyle = .none
        let toggle = makeSwitch(for: row, at: indexPath)
        if row.inContentView {
            // A custom row: its own label and switch side by side.
            cell.contentConfiguration = nil
            let stack = makeStack([makeLabel(row.title), UIView(), toggle], axis: .horizontal)
            stack.tag = 1
            stack.translatesAutoresizingMaskIntoConstraints = false
            cell.contentView.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.leadingAnchor),
                stack.trailingAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.trailingAnchor),
                stack.topAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.topAnchor),
                stack.bottomAnchor.constraint(equalTo: cell.contentView.layoutMarginsGuide.bottomAnchor),
            ])
        } else {
            var content = row.subtitle == nil ? cell.defaultContentConfiguration() : UIListContentConfiguration.subtitleCell()
            content.text = row.title
            content.secondaryText = row.subtitle
            cell.contentConfiguration = content
            cell.accessoryView = toggle
        }
        return cell
    }

    private func makeSwitch(for row: Row, at indexPath: IndexPath) -> UISwitch {
        let toggle = UISwitch()
        toggle.isOn = row.isOn
        toggle.accessibilityLabel = row.switchLabel
        toggle.addAction(UIAction { [weak self] action in
            guard let self else { return }
            let isOn = (action.sender as! UISwitch).isOn
            self.rows[indexPath.row].isOn = isOn
            self.status.text = "\(row.title): \(isOn ? "on" : "off")"
        }, for: .valueChanged)
        return toggle
    }
}

// ─── Dialogs ───

final class UIKitDialogsViewController: UIViewController {
    private let result = makeLabel("Result: None")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let alertButton = UIButton(type: .system)
        alertButton.setTitle("UIKit Alert", for: .normal)
        alertButton.addAction(UIAction { [weak self] _ in self?.showAlert() }, for: .touchUpInside)

        let sheetButton = UIButton(type: .system)
        sheetButton.setTitle("UIKit Action Sheet", for: .normal)
        sheetButton.addAction(UIAction { [weak self] action in
            self?.showSheet(from: action.sender as! UIView)
        }, for: .touchUpInside)

        pin(makeStack([alertButton, sheetButton, result]), in: view)
    }

    private func showAlert() {
        let alert = UIAlertController(title: "Remove item?", message: "It goes to the bin.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Remove", style: .destructive) { [weak self] _ in
            self?.result.text = "Result: Removed"
        })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in
            self?.result.text = "Result: Kept"
        })
        present(alert, animated: true)
    }

    private func showSheet(from source: UIView) {
        let sheet = UIAlertController(title: "Export", message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Export PDF", style: .default) { [weak self] _ in
            self?.result.text = "Result: PDF"
        })
        sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in
            self?.result.text = "Result: Cancelled"
        })
        sheet.popoverPresentationController?.sourceView = source
        present(sheet, animated: true)
    }
}

// ─── Keyboard ───

final class UIKitKeyboardViewController: UIViewController, UITextFieldDelegate {
    private let entered = makeLabel("Nothing entered")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .onDrag
        scroll.alwaysBounceVertical = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        let city = UITextField()
        city.placeholder = "City"
        city.borderStyle = .roundedRect
        city.returnKeyType = .done
        city.autocorrectionType = .no
        city.delegate = self

        let notes = UITextView()
        notes.accessibilityIdentifier = "uikit-notes"
        notes.layer.borderWidth = 1
        notes.layer.borderColor = UIColor.separator.cgColor
        notes.heightAnchor.constraint(equalToConstant: 100).isActive = true

        // Display text, not an input: a UITextView that can't be edited (PILOT-697).
        let terms = UITextView()
        terms.text = "By continuing you accept the terms."
        terms.isEditable = false
        terms.accessibilityIdentifier = "uikit-terms"
        terms.isScrollEnabled = false

        let content = makeStack([terms, city, entered, notes])
        content.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 24),
            content.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 24),
            content.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -24),
            content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
        ])
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        entered.text = "Entered: \(textField.text ?? "")"
        textField.resignFirstResponder()
        return true
    }
}

// ─── Gestures ───

final class UIKitGesturesViewController: UIViewController {
    private let status = makeLabel("Status: Waiting")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let doubleTap = makeTarget("Double tap me", color: .systemGreen)
        let doubleRecognizer = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
        doubleRecognizer.numberOfTapsRequired = 2
        doubleTap.addGestureRecognizer(doubleRecognizer)

        let longPress = makeTarget("Long press me", color: .systemBlue)
        let longRecognizer = UILongPressGestureRecognizer(target: self, action: #selector(longPressed(_:)))
        longRecognizer.minimumPressDuration = 0.8
        longPress.addGestureRecognizer(longRecognizer)

        // PILOT-825: a UIPinchGestureRecognizer, reporting which way it scaled.
        let pinch = makeTarget("Pinch me", color: .systemPurple, height: 200)
        pinch.accessibilityIdentifier = "uikit-pinch-area"
        pinch.addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:))))

        pin(makeStack([status, doubleTap, longPress, pinch]), in: view)
    }

    private func makeTarget(_ text: String, color: UIColor, height: CGFloat = 56) -> UILabel {
        let label = makeLabel(text)
        label.textAlignment = .center
        label.backgroundColor = color.withAlphaComponent(0.2)
        label.heightAnchor.constraint(equalToConstant: height).isActive = true
        label.isUserInteractionEnabled = true
        label.accessibilityTraits = .button
        return label
    }

    @objc private func doubleTapped() { status.text = "Status: Double tapped" }

    @objc private func pinched(_ recognizer: UIPinchGestureRecognizer) {
        if recognizer.state == .ended {
            status.text = recognizer.scale < 1 ? "Status: Pinched in" : "Status: Pinched out"
        }
    }

    @objc private func longPressed(_ recognizer: UILongPressGestureRecognizer) {
        if recognizer.state == .began { status.text = "Status: Long pressed" }
    }
}

// ─── Back key ───

/// A UINavigationController of its own (PILOT-1225): its root has an Edit
/// button on the leading side and no back button; the pushed screen has
/// UIKit's back button.
struct UIKitBackKeyStack: UIViewControllerRepresentable {
    let close: () -> Void
    func makeUIViewController(context: Context) -> UINavigationController {
        UINavigationController(rootViewController: UIKitBackKeyRootViewController(close: close))
    }
    func updateUIViewController(_ controller: UINavigationController, context: Context) {}
}

final class UIKitBackKeyRootViewController: UIViewController {
    private let close: () -> Void
    private let editingStatus = makeLabel("Editing: off")

    init(close: @escaping () -> Void) {
        self.close = close
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        title = "UIKit Root"
        navigationItem.leftBarButtonItem = editButtonItem
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: "Close", primaryAction: UIAction { [weak self] _ in self?.close() }
        )
        let push = UIButton(type: .system)
        push.setTitle("Open UIKit Detail", for: .normal)
        push.addAction(UIAction { [weak self] _ in
            let detail = UIViewController()
            detail.view.backgroundColor = .systemBackground
            detail.title = "UIKit Detail"
            pin(makeLabel("UIKit detail content"), in: detail.view)
            self?.navigationController?.pushViewController(detail, animated: true)
        }, for: .touchUpInside)
        pin(makeStack([editingStatus, push]), in: view)
    }

    override func setEditing(_ editing: Bool, animated: Bool) {
        super.setEditing(editing, animated: animated)
        editingStatus.text = "Editing: \(editing ? "on" : "off")"
    }
}

// ─── Prefilled fields ───

/// The UIKit counterparts of `PrefilledView` (PILOT-1653): a text field, a
/// number-pad field, a text view and a secure field, each starting with a
/// value, each echoed below it as it changes.
final class UIKitPrefilledViewController: UIViewController, UITextViewDelegate {
    private let email = UITextField()
    private let card = UITextField()
    private let notes = UITextView()
    private let secret = UITextField()
    private let emailEcho = makeLabel("")
    private let cardEcho = makeLabel("")
    private let notesEcho = makeLabel("")
    private let secretEcho = makeLabel("")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        email.placeholder = "UIKit long email"
        email.text = Prefilled.email
        email.borderStyle = .roundedRect
        email.autocorrectionType = .no
        email.autocapitalizationType = .none

        card.placeholder = "UIKit card number"
        card.text = Prefilled.card
        card.borderStyle = .roundedRect
        card.keyboardType = .numberPad

        notes.text = Prefilled.notes
        notes.font = .preferredFont(forTextStyle: .body)
        notes.accessibilityIdentifier = "uikit-prefilled-notes"
        notes.autocorrectionType = .no
        notes.autocapitalizationType = .none
        notes.layer.borderWidth = 1
        notes.layer.borderColor = UIColor.separator.cgColor
        notes.heightAnchor.constraint(equalToConstant: 100).isActive = true
        notes.delegate = self

        secret.placeholder = "UIKit PIN"
        secret.text = Prefilled.secret
        secret.isSecureTextEntry = true
        secret.borderStyle = .roundedRect

        for field in [email, card, secret] {
            field.addTarget(self, action: #selector(echo), for: .editingChanged)
        }
        echo()

        let content = makeStack([email, emailEcho, card, cardEcho, notes, notesEcho, secret, secretEcho])
        content.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
            content.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            content.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
        ])
    }

    func textViewDidChange(_ textView: UITextView) { echo() }

    @objc private func echo() {
        emailEcho.text = "UIKit email: \(email.text ?? "")"
        cardEcho.text = "UIKit card: \(card.text ?? "")"
        notesEcho.text = "UIKit notes: \(Prefilled.oneLine(notes.text ?? ""))"
        secretEcho.text = "UIKit secret length: \(secret.text?.count ?? 0)"
    }
}
