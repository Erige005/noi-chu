// Nổi Chữ helper: a tiny HTTP server on 127.0.0.1 that runs Apple Vision OCR.
//
//   GET  /ping  -> "ok", or 503 when Vision itself is not working
//   POST /ocr   (body: image bytes) -> {"w","h","blocks":[{"box":[x1,y1,x2,y2],"size","lines":[...]}]}
//
// Requests must carry the header "X-Noi-Chu: 1". Browsers cannot send a custom
// header to another origin without a CORS preflight, which we never answer, so
// ordinary web pages cannot use this server.

import CoreGraphics
import Foundation
import ImageIO
import Network
import Vision

let port: UInt16 = 47853
let maxBody = 40 * 1024 * 1024
// One recognition at a time: several at once can hang Vision on the Neural Engine.
// Each takes a fraction of a second, so the queue stays short.
let work = DispatchQueue(label: "ocr", qos: .userInitiated)

// If Vision hangs anyway, quit; launchd starts a fresh helper.
var busySince: Date?
func guarded<T>(_ body: () throws -> T) rethrows -> T {
    busySince = Date()
    defer { busySince = nil }
    return try body()
}
let watchdog = DispatchSource.makeTimerSource(queue: .global())
watchdog.schedule(deadline: .now() + 5, repeating: 5)
watchdog.setEventHandler {
    if let t = busySince, Date().timeIntervalSince(t) > 20 {
        FileHandle.standardError.write(Data("vision hung, restarting\n".utf8))
        exit(2)
    }
}
watchdog.resume()

// MARK: - OCR

struct Line {
    var text: String
    var x, y, w, h: Double
    var cx: Double { x + w / 2 }
}

func textRequest() -> VNRecognizeTextRequest {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["en-US"]
    req.usesLanguageCorrection = true
    return req
}

// Vision can stop working system-wide (the Neural Engine refuses its model) while
// this process looks fine, so the ping runs a real, tiny recognition.
func selfTest() throws {
    let ctx = CGContext(data: nil, width: 64, height: 32, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    ctx.setFillColor(gray: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 32))
    try VNImageRequestHandler(cgImage: ctx.makeImage()!).perform([textRequest()])
}

func recognize(_ data: Data) throws -> [String: Any] {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else { throw NSError(domain: "noi-chu", code: 415, userInfo: [NSLocalizedDescriptionKey: "not an image"]) }
    let W = Double(img.width), H = Double(img.height)

    let req = textRequest()
    try VNImageRequestHandler(cgImage: img).perform([req])

    var lines: [Line] = []
    for o in req.results ?? [] {
        guard let c = o.topCandidates(1).first, c.confidence >= 0.3 else { continue }
        let text = c.string.trimmingCharacters(in: .whitespaces)
        if text.isEmpty { continue }
        let b = o.boundingBox // normalized, origin bottom-left
        lines.append(Line(text: text, x: b.minX * W, y: (1 - b.maxY) * H, w: b.width * W, h: b.height * H))
    }

    return ["w": W, "h": H, "blocks": group(lines).map { blk -> [String: Any] in
        let x1 = blk.map { $0.x }.min()!, y1 = blk.map { $0.y }.min()!
        let x2 = blk.map { $0.x + $0.w }.max()!, y2 = blk.map { $0.y + $0.h }.max()!
        let heights = blk.map { $0.h }.sorted()
        return [
            "box": [x1, y1, x2, y2],
            "size": heights[heights.count / 2],
            "lines": blk.map { $0.text },
        ]
    }]
}

// Lines of one speech bubble sit on top of each other, roughly centered, with
// a gap smaller than a line and similar letter height.
func group(_ lines: [Line]) -> [[Line]] {
    var parent = Array(lines.indices)
    func find(_ i: Int) -> Int {
        var i = i
        while parent[i] != i { parent[i] = parent[parent[i]]; i = parent[i] }
        return i
    }
    for i in lines.indices {
        for j in lines.indices where j > i {
            let a = lines[i], b = lines[j]
            let big = max(a.h, b.h), small = min(a.h, b.h)
            if big > small * 1.8 { continue }
            let gap = max(a.y, b.y) - min(a.y + a.h, b.y + b.h)
            if gap > big * 0.9 { continue }
            let overlap = min(a.x + a.w, b.x + b.w) - max(a.x, b.x)
            if overlap <= 0 && abs(a.cx - b.cx) > max(a.w, b.w) / 2 { continue }
            parent[find(i)] = find(j)
        }
    }
    var groups: [Int: [Line]] = [:]
    for i in lines.indices { groups[find(i), default: []].append(lines[i]) }
    return groups.values
        .map { $0.sorted { $0.y < $1.y } }
        .sorted { ($0[0].y, $0[0].x) < ($1[0].y, $1[0].x) }
}

// MARK: - HTTP

func respond(_ conn: NWConnection, _ status: String, _ type: String, _ body: Data) {
    var head = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    if status.hasPrefix("204") { head = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n" }
    conn.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in conn.cancel() })
}

func json(_ obj: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
}

func handle(_ conn: NWConnection, _ buf: Data) {
    let sep = Data("\r\n\r\n".utf8)
    guard let end = buf.range(of: sep) else {
        if buf.count > 64 * 1024 { return respond(conn, "431 Too Large", "text/plain", Data()) }
        return read(conn, buf)
    }
    let head = String(decoding: buf[..<end.lowerBound], as: UTF8.self)
    let reqLine = head.split(separator: "\r\n").first.map(String.init) ?? ""
    var headers: [String: String] = [:]
    for h in head.split(separator: "\r\n").dropFirst() {
        if let c = h.firstIndex(of: ":") {
            headers[h[..<c].lowercased()] = h[h.index(after: c)...].trimmingCharacters(in: .whitespaces)
        }
    }
    let length = Int(headers["content-length"] ?? "0") ?? 0
    if length > maxBody { return respond(conn, "413 Too Large", "text/plain", Data()) }
    let body = buf[end.upperBound...]
    if body.count < length { return read(conn, buf) }

    if headers["x-noi-chu"] != "1" { return respond(conn, "403 Forbidden", "text/plain", Data()) }
    let parts = reqLine.split(separator: " ")
    let method = parts.first ?? "", path = parts.count > 1 ? parts[1] : ""

    switch (method, path) {
    case ("GET", "/ping"):
        work.async {
            do { try guarded(selfTest); respond(conn, "200 OK", "text/plain", Data("ok".utf8)) }
            catch { respond(conn, "503 Service Unavailable", "text/plain", Data(error.localizedDescription.utf8)) }
        }
    case ("POST", "/ocr"):
        let image = Data(body.prefix(length))
        work.async {
            do { respond(conn, "200 OK", "application/json", json(try guarded { try recognize(image) })) }
            catch { respond(conn, "422 Unprocessable", "application/json", json(["error": error.localizedDescription])) }
        }
    default:
        respond(conn, "404 Not Found", "text/plain", Data())
    }
}

func read(_ conn: NWConnection, _ buf: Data) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, done, err in
        if err != nil { return conn.cancel() }
        let next = buf + (data ?? Data())
        if done && data == nil { return conn.cancel() }
        handle(conn, next)
    }
}

let params = NWParameters.tcp
params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
params.allowLocalEndpointReuse = true
let listener = try NWListener(using: params)
listener.newConnectionHandler = { conn in
    conn.start(queue: .global())
    read(conn, Data())
}
listener.stateUpdateHandler = { state in
    if case .failed(let e) = state {
        FileHandle.standardError.write(Data("listener failed: \(e)\n".utf8))
        exit(1)
    }
    if case .ready = state { print("noi-chu helper on 127.0.0.1:\(port)") }
}
listener.start(queue: .main)
dispatchMain()
