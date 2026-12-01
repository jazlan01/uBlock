/*******************************************************************************

    uBlock Origin - a comprehensive, efficient content blocker
    Copyright (C) 2014-present Raymond Hill

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see {http://www.gnu.org/licenses/}.

    Home: https://github.com/gorhill/uBlock
*/

// Host app. Its only jobs: carry the extensions, and tell the user which
// ones to enable in Safari. All filtering logic lives in the web extension
// (uBO itself) and in WebKit (native content blockers).

import SafariServices
import SwiftUI

@main
struct UBlockApp: App {
    var body: some Scene {
        WindowGroup {
            StatusView()
                .frame(minWidth: 520, minHeight: 420)
        }
        .windowResizability(.contentSize)
    }
}

@MainActor
final class StatusModel: ObservableObject {
    struct Item: Identifiable {
        let id: String
        let title: String
        let detail: String
        var enabled: Bool?
    }

    @Published var items: [Item] = []

    func refresh() {
        let state = BlockerStore.shared.loadState()
        var items = [Item(
            id: UBOConfig.webExtensionIdentifier,
            title: "uBlock Origin",
            detail: "Filter lists, automatic updates, cosmetic filtering, scriptlets, popup panel",
            enabled: nil
        )]
        for index in 0..<UBOConfig.shardCount {
            let rules = state[String(index)]?.ruleCount ?? 0
            items.append(Item(
                id: UBOConfig.blockerIdentifier(index),
                title: "uBlock Origin Network \(index + 1)",
                detail: rules > 1 ? "\(rules.formatted()) native rules" : "Standby (used when more lists are enabled)",
                enabled: nil
            ))
        }
        self.items = items

        SFSafariExtensionManager.getStateOfSafariExtension(
            withIdentifier: UBOConfig.webExtensionIdentifier
        ) { state, _ in
            Task { @MainActor in self.setEnabled(UBOConfig.webExtensionIdentifier, state?.isEnabled) }
        }
        for index in 0..<UBOConfig.shardCount {
            let identifier = UBOConfig.blockerIdentifier(index)
            SFContentBlockerManager.getStateOfContentBlocker(withIdentifier: identifier) { state, _ in
                Task { @MainActor in self.setEnabled(identifier, state?.isEnabled) }
            }
        }
    }

    private func setEnabled(_ identifier: String, _ enabled: Bool?) {
        guard let index = items.firstIndex(where: { $0.id == identifier }) else { return }
        items[index].enabled = enabled ?? false
    }

    var allEnabled: Bool {
        items.allSatisfy { $0.enabled == true }
    }

    func openSafariSettings() {
        SFSafariApplication.showPreferencesForExtension(
            withIdentifier: UBOConfig.webExtensionIdentifier
        ) { _ in }
    }
}

struct StatusView: View {
    @StateObject private var model = StatusModel()

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("uBlock Origin for Safari")
                .font(.title)
            Text(model.allEnabled
                 ? "Everything is enabled. Network requests are blocked natively by Safari, and filter lists update automatically."
                 : "Enable every item below in Safari → Settings → Extensions. The network blockers hold uBO's filter lists compiled for Safari's native engine; uBO keeps them up to date automatically.")
                .fixedSize(horizontal: false, vertical: true)
            List(model.items) { item in
                HStack {
                    Image(systemName: icon(item.enabled))
                        .foregroundStyle(color(item.enabled))
                    VStack(alignment: .leading) {
                        Text(item.title)
                        Text(item.detail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            HStack {
                Button("Open Safari Extension Settings") { model.openSafariSettings() }
                    .keyboardShortcut(.defaultAction)
                Button("Refresh") { model.refresh() }
            }
        }
        .padding(20)
        .onAppear {
            model.refresh()
            // Pick up shards written while the app was not running
            BlockerStore.shared.reloadAll {
                Task { @MainActor in model.refresh() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.refresh()
        }
    }

    private func icon(_ enabled: Bool?) -> String {
        switch enabled {
        case .some(true): return "checkmark.circle.fill"
        case .some(false): return "exclamationmark.circle"
        case .none: return "circle.dotted"
        }
    }

    private func color(_ enabled: Bool?) -> Color {
        switch enabled {
        case .some(true): return .green
        case .some(false): return .orange
        case .none: return .secondary
        }
    }
}
