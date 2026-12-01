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

// One content-blocker extension per shard. Safari calls this only when the
// shard is (re)loaded, then compiles the JSON into native bytecode: no code
// of ours runs while pages load.

import Foundation

final class ContentBlockerRequestHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let item = NSExtensionItem()
        if let url = rulesURL(), let provider = NSItemProvider(contentsOf: url) {
            item.attachments = [provider]
        }
        context.completeRequest(returningItems: [item], completionHandler: nil)
    }

    private func rulesURL() -> URL? {
        let raw = Bundle.main.object(forInfoDictionaryKey: "UBOShardIndex")
        let index = (raw as? NSNumber)?.intValue ?? Int(raw as? String ?? "") ?? -1
        if
            index >= 0,
            let url = BlockerStore.shared.shardURL(index),
            FileManager.default.fileExists(atPath: url.path)
        {
            return url
        }
        // Until uBO's first sync: a rule list which matches nothing
        return Bundle.main.url(forResource: "placeholder", withExtension: "json")
    }
}
