import Foundation

/// The part of `tailscale serve status --json` that says which tailnet name forwards HTTPS to fleetd.
///
/// Tailscale files each entry under the MagicDNS name the Mac had at that moment. When the Mac is
/// renamed (macOS itself appends "(2)" on a name clash), the entry stays under the old name and
/// the new name answers nothing, although our port is still listed.
public struct ServeConfig: Decodable, Sendable {
    public enum Forwarding: Sendable, Equatable {
        case currentName
        /// fleetd is still published under its previous name, and the current one is free.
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

        func forwards(toLocalPort port: Int) -> Bool {
            guard let target = proxy.flatMap(URLComponents.init(string:)) else { return false }
            return target.scheme == "http" && target.host == "127.0.0.1" && target.port == port
                && ["", "/"].contains(target.path)
        }
    }

    /// The port of the plain `https://<host>` URL that other devices open.
    private static let httpsPort = 443

    /// Keyed by "<host>:<port>"; missing when nothing is served.
    private let web: [String: Site]?

    enum CodingKeys: String, CodingKey { case web = "Web" }

    /// `null` is a valid status too: nothing was ever served.
    public static func parse(_ json: Data) throws -> ServeConfig {
        try JSONDecoder().decode(ServeConfig?.self, from: json) ?? ServeConfig(web: nil)
    }

    /// `previousHost` is the name fleetd was last published under. Entries of other names do not
    /// count: `tailscale serve … off` only removes the current name's entry, so older ones
    /// outlive a serve that the owner turned off.
    public func forwarding(host: String, previousHost: String?, port: Int) -> Forwarding {
        if let current = rootHandler(of: host) {
            return current.forwards(toLocalPort: port) ? .currentName : .off
        }
        let previous = previousHost.flatMap(rootHandler(of:))
        return previous?.forwards(toLocalPort: port) == true ? .oldNameOnly : .off
    }

    private func rootHandler(of host: String) -> Handler? {
        web?["\(host):\(Self.httpsPort)"]?.handlers?["/"]
    }
}
