import Foundation

/// The part of `tailscale serve status --json` that says which tailnet name forwards HTTPS to fleetd.
///
/// Tailscale files each entry under the MagicDNS name the Mac had at that moment. When the Mac is
/// renamed (macOS itself appends "(2)" on a name clash), the entry stays under the old name and
/// the new name answers nothing, although our port is still listed.
public struct ServeConfig: Decodable, Sendable {
    public enum Forwarding: Sendable, Equatable {
        case currentName
        /// fleetd was published, then the Mac got another name.
        case oldNameOnly
        /// Not published, or the current name belongs to another service.
        case off
    }

    private struct Site: Decodable {
        let handlers: [String: Handler]?

        enum CodingKeys: String, CodingKey { case handlers = "Handlers" }
    }

    private struct Handler: Decodable {
        let proxy: String?

        enum CodingKeys: String, CodingKey { case proxy = "Proxy" }
    }

    /// The port of the plain `https://<host>` URL that other devices open.
    private static let httpsPort = 443

    /// Keyed by "<host>:<port>"; missing when nothing is served.
    private let web: [String: Site]?

    enum CodingKeys: String, CodingKey { case web = "Web" }

    public static func parse(_ json: Data) throws -> ServeConfig {
        try JSONDecoder().decode(ServeConfig.self, from: json)
    }

    public func forwarding(host: String, port: Int) -> Forwarding {
        let sites = web ?? [:]
        let fleetd = "http://127.0.0.1:\(port)"
        if let current = sites["\(host):\(Self.httpsPort)"]?.handlers?["/"] {
            return current.proxy == fleetd ? .currentName : .off
        }
        let isUnderOldName = sites.contains { address, site in
            address.hasSuffix(":\(Self.httpsPort)") && site.handlers?["/"]?.proxy == fleetd
        }
        return isUnderOldName ? .oldNameOnly : .off
    }
}
