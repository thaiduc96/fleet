import Foundation
import FleetCore

/// The bits of Tailscale Fleet needs: is it running, what is this Mac's MagicDNS
/// name, and is `tailscale serve` forwarding HTTPS to fleetd.
enum Tailscale {
    struct Status {
        let running: Bool
        let dnsName: String?   // "macbook-pro.tail1234.ts.net"
        var url: String? { dnsName.map { "https://\($0)" } }
    }

    static var cli: String? {
        ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale",
         "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
            .first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    static var installed: Bool { cli != nil }

    static func status() -> Status {
        guard let cli else { return Status(running: false, dnsName: nil) }
        let r = Shell.run(cli, ["status", "--json"], timeout: 10)
        guard r.ok, let data = r.stdout.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return Status(running: false, dnsName: nil)
        }
        let running = (obj["BackendState"] as? String) == "Running"
        var dns = ((obj["Self"] as? [String: Any])?["DNSName"] as? String) ?? ""
        while dns.hasSuffix(".") { dns.removeLast() }
        return Status(running: running, dnsName: dns.isEmpty ? nil : dns)
    }

    struct UnreadableServeStatus: LocalizedError {
        let detail: String
        var errorDescription: String? { "Không đọc được 'tailscale serve status': \(detail)" }
    }

    /// Under which name `tailscale serve` forwards to our port.
    static func forwarding(host: String, previousHost: String? = nil, port: Int) throws -> ServeConfig.Forwarding {
        guard let cli else { return .off }
        let r = Shell.run(cli, ["serve", "status", "--json"], timeout: 10)
        guard r.ok else {
            throw UnreadableServeStatus(detail: r.stderr.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        do {
            return try ServeConfig.parse(Data(r.stdout.utf8))
                .forwarding(host: host, previousHost: previousHost, port: port)
        } catch {
            throw UnreadableServeStatus(detail: error.localizedDescription)
        }
    }

    /// `tailscale serve --bg <port>`; returns an error message, or nil on success.
    /// Fails with a link when Serve is not enabled for the tailnet yet.
    static func serve(host: String, port: Int) -> String? {
        guard let cli else { return "Chưa cài Tailscale" }
        let r = Shell.run(cli, ["serve", "--bg", String(port)], timeout: 20)
        do {
            if r.ok, try forwarding(host: host, port: port) == .currentName { return nil }
        } catch { return error.localizedDescription }
        let text = (r.stdout + r.stderr).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "tailscale serve thất bại" : text
    }
}
