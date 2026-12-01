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

// Shared by the host app, the web extension handler and the content
// blocker extensions.
//
// The web extension (uBO's background page) compiles filter lists into
// WebKit content-blocker rule lists, then streams them here through native
// messaging. This store writes them into the app group container, where
// each content-blocker extension picks up its own shard, then asks Safari
// to recompile the shards which changed.

import CryptoKit
import Foundation
import SafariServices
import os

enum UBOConfig {
    // Must match the number of content-blocker targets in project.yml, and
    // DEFAULT_SHARD_COUNT in platform/safari/webkit-blocker.js
    static let shardCount = 4

    static var bundlePrefix: String { infoString("UBOBundlePrefix") }
    static var appGroup: String { infoString("UBOAppGroup") }

    static var webExtensionIdentifier: String { "\(bundlePrefix).extension" }

    static func blockerIdentifier(_ index: Int) -> String {
        "\(bundlePrefix).blocker\(index)"
    }

    private static func infoString(_ key: String) -> String {
        Bundle.main.object(forInfoDictionaryKey: key) as? String ?? ""
    }
}

final class BlockerStore {
    static let shared = BlockerStore()

    typealias Reply = [String: Any]

    private let fileManager = FileManager.default
    private let logger = Logger(subsystem: "ubo.safari", category: "BlockerStore")

    // Generous upper bounds, to reject malformed messages early
    private let maxChunksPerShard = 512
    private let maxShardBytes: UInt64 = 256 * 1024 * 1024
    private let stagingMaxAge: TimeInterval = 3600

    // MARK: - Locations

    var rootURL: URL? {
        fileManager
            .containerURL(forSecurityApplicationGroupIdentifier: UBOConfig.appGroup)?
            .appendingPathComponent("Blockers", isDirectory: true)
    }

    func shardURL(_ index: Int) -> URL? {
        rootURL?.appendingPathComponent("shard-\(index).json")
    }

    private var stateURL: URL? {
        rootURL?.appendingPathComponent("state.json")
    }

    private var stagingRootURL: URL? {
        rootURL?.appendingPathComponent("staging", isDirectory: true)
    }

    private func stagingURL(_ txid: String) -> URL? {
        // Transaction ids are UUIDs: never let a message choose a path
        guard UUID(uuidString: txid) != nil else { return nil }
        return stagingRootURL?.appendingPathComponent(txid.lowercased(), isDirectory: true)
    }

    // MARK: - Persistent state

    struct ShardState: Codable {
        var sha256: String
        var ruleCount: Int
        var updated: Date
    }

    func loadState() -> [String: ShardState] {
        guard let url = stateURL, let data = try? Data(contentsOf: url) else { return [:] }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode([String: ShardState].self, from: data)) ?? [:]
    }

    private func saveState(_ state: [String: ShardState]) throws {
        guard let url = stateURL else { throw StoreError.noContainer }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        try encoder.encode(state).write(to: url, options: .atomic)
    }

    enum StoreError: LocalizedError {
        case noContainer
        case badRequest(String)
        case integrity(String)

        var errorDescription: String? {
            switch self {
            case .noContainer: return "app group container unavailable"
            case .badRequest(let detail): return "bad request: \(detail)"
            case .integrity(let detail): return "integrity check failed: \(detail)"
            }
        }
    }

    // MARK: - Native messaging entry point

    func handle(_ message: [String: Any], reply: @escaping (Reply) -> Void) {
        let what = message["what"] as? String ?? ""
        do {
            switch what {
            case "status":
                status(reply: reply)
            case "begin":
                try begin(message)
                reply(["ok": true])
            case "chunk":
                try chunk(message)
                reply(["ok": true])
            case "commit":
                try commit(message, reply: reply)
            case "abort":
                if let txid = message["txid"] as? String, let url = stagingURL(txid) {
                    try? fileManager.removeItem(at: url)
                }
                reply(["ok": true])
            default:
                throw StoreError.badRequest("unknown command '\(what)'")
            }
        } catch {
            logger.error("\(what, privacy: .public): \(error.localizedDescription, privacy: .public)")
            reply(["ok": false, "error": error.localizedDescription])
        }
    }

    // MARK: - Commands

    private func status(reply: @escaping (Reply) -> Void) {
        let state = loadState()
        let group = DispatchGroup()
        let lock = NSLock()
        var enabled = [Int: Bool]()
        for index in 0..<UBOConfig.shardCount {
            group.enter()
            SFContentBlockerManager.getStateOfContentBlocker(
                withIdentifier: UBOConfig.blockerIdentifier(index)
            ) { blockerState, _ in
                lock.lock()
                enabled[index] = blockerState?.isEnabled ?? false
                lock.unlock()
                group.leave()
            }
        }
        group.notify(queue: .global(qos: .userInitiated)) {
            let shards: [[String: Any]] = (0..<UBOConfig.shardCount).map { index in
                let entry = state[String(index)]
                let fileExists = self.shardURL(index).map {
                    self.fileManager.fileExists(atPath: $0.path)
                } ?? false
                return [
                    "index": index,
                    // A missing file means Safari would load the placeholder
                    "sha256": fileExists ? (entry?.sha256 ?? "") : "",
                    "ruleCount": entry?.ruleCount ?? 0,
                    "enabled": enabled[index] ?? false,
                ]
            }
            reply(["ok": true, "shardCount": UBOConfig.shardCount, "shards": shards])
        }
    }

    private func begin(_ message: [String: Any]) throws {
        guard let txid = message["txid"] as? String, let url = stagingURL(txid) else {
            throw StoreError.badRequest("invalid txid")
        }
        cleanupStaleStaging()
        try fileManager.createDirectory(at: url, withIntermediateDirectories: true)
    }

    private func chunk(_ message: [String: Any]) throws {
        guard
            let txid = message["txid"] as? String,
            let dir = stagingURL(txid),
            let shard = (message["shard"] as? NSNumber)?.intValue,
            (0..<UBOConfig.shardCount).contains(shard),
            let seq = (message["seq"] as? NSNumber)?.intValue,
            (0..<maxChunksPerShard).contains(seq),
            let data = (message["data"] as? String)?.data(using: .utf8)
        else {
            throw StoreError.badRequest("invalid chunk")
        }
        guard fileManager.fileExists(atPath: dir.path) else {
            throw StoreError.badRequest("unknown transaction")
        }
        // One file per chunk: idempotent, and independent of whether the
        // extension process survives between messages.
        try data.write(to: dir.appendingPathComponent("shard-\(shard).part-\(seq)"), options: .atomic)
    }

    private func commit(_ message: [String: Any], reply: @escaping (Reply) -> Void) throws {
        guard
            let txid = message["txid"] as? String,
            let dir = stagingURL(txid),
            let shards = message["shards"] as? [[String: Any]],
            let root = rootURL
        else {
            throw StoreError.badRequest("invalid commit")
        }
        defer { try? fileManager.removeItem(at: dir) }

        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        var state = loadState()
        var results = [Int: [String: Any]]()
        var toReload = [Int]()
        let previousState = state

        for entry in shards {
            guard
                let index = (entry["index"] as? NSNumber)?.intValue,
                (0..<UBOConfig.shardCount).contains(index),
                let expectedHash = entry["sha256"] as? String,
                let chunkCount = (entry["chunkCount"] as? NSNumber)?.intValue,
                (1...maxChunksPerShard).contains(chunkCount)
            else {
                throw StoreError.badRequest("invalid shard entry")
            }
            let ruleCount = (entry["ruleCount"] as? NSNumber)?.intValue ?? 0
            do {
                let assembled = dir.appendingPathComponent("shard-\(index).json")
                let actualHash = try assemble(dir: dir, shard: index, chunkCount: chunkCount, into: assembled)
                guard actualHash == expectedHash else {
                    throw StoreError.integrity("shard \(index) hash mismatch")
                }
                try install(assembled, shard: index)
                state[String(index)] = ShardState(sha256: actualHash, ruleCount: ruleCount, updated: Date())
                toReload.append(index)
            } catch {
                results[index] = ["index": index, "ok": false, "error": error.localizedDescription]
            }
        }
        try saveState(state)

        // Ask Safari to recompile the changed shards, concurrently
        let group = DispatchGroup()
        let lock = NSLock()
        for index in toReload {
            group.enter()
            reload(index) { error in
                lock.lock()
                if let error {
                    results[index] = ["index": index, "ok": false, "error": error]
                } else {
                    results[index] = ["index": index, "ok": true]
                }
                lock.unlock()
                group.leave()
            }
        }
        group.notify(queue: .global(qos: .userInitiated)) {
            // Roll back shards which Safari refused to compile
            let failed = results.values.compactMap { result -> Int? in
                (result["ok"] as? Bool) == true ? nil : result["index"] as? Int
            }
            if failed.isEmpty == false {
                var restored = self.loadState()
                for index in failed where toReload.contains(index) {
                    self.restoreBackup(shard: index)
                    restored[String(index)] = previousState[String(index)]
                    self.reload(index) { _ in }
                }
                try? self.saveState(restored)
            }
            let ordered = results.keys.sorted().compactMap { results[$0] }
            reply(["ok": true, "results": ordered])
        }
    }

    // MARK: - Helpers

    private func assemble(dir: URL, shard: Int, chunkCount: Int, into output: URL) throws -> String {
        fileManager.createFile(atPath: output.path, contents: nil)
        let handle = try FileHandle(forWritingTo: output)
        defer { try? handle.close() }
        var hasher = SHA256()
        var total: UInt64 = 0
        for seq in 0..<chunkCount {
            let part = dir.appendingPathComponent("shard-\(shard).part-\(seq)")
            guard let data = try? Data(contentsOf: part) else {
                throw StoreError.integrity("shard \(shard) missing chunk \(seq)")
            }
            total += UInt64(data.count)
            guard total <= maxShardBytes else {
                throw StoreError.integrity("shard \(shard) too large")
            }
            hasher.update(data: data)
            try handle.write(contentsOf: data)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func install(_ assembled: URL, shard index: Int) throws {
        guard let destination = shardURL(index) else { throw StoreError.noContainer }
        let backup = destination.appendingPathExtension("bak")
        try? fileManager.removeItem(at: backup)
        if fileManager.fileExists(atPath: destination.path) {
            try fileManager.copyItem(at: destination, to: backup)
            _ = try fileManager.replaceItemAt(destination, withItemAt: assembled)
        } else {
            try fileManager.moveItem(at: assembled, to: destination)
        }
    }

    private func restoreBackup(shard index: Int) {
        guard let destination = shardURL(index) else { return }
        let backup = destination.appendingPathExtension("bak")
        if fileManager.fileExists(atPath: backup.path) {
            _ = try? fileManager.replaceItemAt(destination, withItemAt: backup)
        } else {
            try? fileManager.removeItem(at: destination)
        }
    }

    func reload(_ index: Int, completion: @escaping (String?) -> Void) {
        SFContentBlockerManager.reloadContentBlocker(
            withIdentifier: UBOConfig.blockerIdentifier(index)
        ) { error in
            completion(error.map { "Safari could not load shard \(index): \($0.localizedDescription)" })
        }
    }

    func reloadAll(completion: @escaping () -> Void = {}) {
        let group = DispatchGroup()
        for index in 0..<UBOConfig.shardCount {
            group.enter()
            reload(index) { _ in group.leave() }
        }
        group.notify(queue: .main, execute: completion)
    }

    private func cleanupStaleStaging() {
        guard
            let root = stagingRootURL,
            let entries = try? fileManager.contentsOfDirectory(
                at: root,
                includingPropertiesForKeys: [.contentModificationDateKey]
            )
        else { return }
        let now = Date()
        for entry in entries {
            let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]))?
                .contentModificationDate ?? .distantPast
            if now.timeIntervalSince(modified) > stagingMaxAge {
                try? fileManager.removeItem(at: entry)
            }
        }
    }
}
