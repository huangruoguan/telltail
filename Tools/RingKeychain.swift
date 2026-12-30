import Foundation
import Security

// Local macOS launcher. No credential export command, secret arguments or logs.
@main
struct RingKeychain {
    static let fields = ["clientid": "RING_CLIENT_ID", "clientsecret": "RING_CLIENT_SECRET",
                         "hmacsignaturekey": "RING_HMAC_KEY"]
    static var item: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "Telltail Ring Staging",
         kSecAttrAccount as String: "ring-app"]
    }

    static func stop(_ message: String) -> Never {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(1)
    }

    static func validate(_ values: [String: String]) {
        guard Set(values.keys) == Set(fields.values),
              values.values.allSatisfy({ $0.range(of: #"^[A-Za-z0-9+/_=.:-]{8,1024}$"#, options: .regularExpression) != nil })
        else { stop("Expected exactly the three Ring app credentials.") }
    }

    // Ring exports three two-column lines. Accept single quoted CSV fields
    // with double-quote delimiters, and reject ambiguous or duplicate rows.
    static func parse(_ text: String) -> [String: String] {
        func field(_ input: Substring) -> String {
            let value = input.trimmingCharacters(in: .whitespaces)
            if value.count >= 2 && value.first == "\"" && value.last == "\"" {
                return String(value.dropFirst().dropLast())
            }
            return value
        }
        var result = [String: String]()
        let csv = text.hasPrefix("\u{feff}") ? text.dropFirst() : text[...]
        for row in csv.split(whereSeparator: \.isNewline) {
            let pair = row.split(separator: ",", omittingEmptySubsequences: false)
            guard pair.count == 2 else { stop("Unexpected Ring CSV row format.") }
            let label = field(pair[0]).lowercased().filter { !" _-:".contains($0) }
            guard let name = fields[label], result[name] == nil else { stop("Unknown or duplicate Ring field.") }
            result[name] = field(pair[1])
        }
        validate(result)
        return result
    }

    static func read() -> [String: String] {
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var output: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &output)
        guard status == errSecSuccess, let data = output as? Data,
              let values = try? JSONDecoder().decode([String: String].self, from: data)
        else { stop("Cannot read Telltail Ring Staging from Keychain (status \(status)).") }
        validate(values)
        return values
    }

    static func store(_ file: String) {
        guard let handle = FileHandle(forReadingAtPath: file),
              let bytes = try? handle.read(upToCount: 8193), bytes.count <= 8192,
              let text = String(data: bytes, encoding: .utf8)
        else { stop("Cannot read a small UTF-8 Ring credentials file.") }
        let values = parse(text)
        var query = item
        query[kSecAttrLabel as String] = "Telltail Ring Staging"
        query[kSecValueData as String] = try? JSONEncoder().encode(values)
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecDuplicateItem else {
            stop("Cannot add Telltail Ring Staging to Keychain (status \(status)).")
        }
        guard read() == values else { stop("Different credentials already exist. Nothing was overwritten.") }
        print("Verified all three Ring credentials in macOS Keychain.")
    }

    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.count == 2 && args[0] == "--import" { store(args[1]); return }
        guard args == ["--check"] || args == ["--start"] else {
            stop("Usage: Tools/ring-staging --import <file.csv> | --check | --start")
        }
        let keys = read()
        let root = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent()
        let process = Process()
        process.currentDirectoryURL = root
        process.executableURL = URL(fileURLWithPath: "/Applications/ChatGPT.app/Contents/Resources/node")
        process.arguments = args == ["--check"] ? ["Tools/check-ring.mjs"] :
            ["--env-file-if-exists=.env.staging","backend/server.mjs","--ring-staging"]
        let allowed = ["HOME","PATH","TMPDIR","PORT","PUBLIC_ORIGIN","GOOGLE_CLIENT_ID","GOOGLE_CLIENT_SECRET",
                       "TELLTAIL_KEY","TELLTAIL_OWNER_GOOGLE_EMAIL"]
        let env = ProcessInfo.processInfo.environment.filter { allowed.contains($0.key) }
        process.environment = env.merging(keys) { _, key in key }
        do { try process.run() } catch { stop("Cannot launch the local Node runtime.") }
        process.waitUntilExit()
        exit(process.terminationStatus)
    }
}
