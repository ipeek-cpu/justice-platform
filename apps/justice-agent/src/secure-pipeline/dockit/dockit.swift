// dockit — on-Mini document toolkit for the secure pipeline (Phase 0).
//
// Wraps ONLY Apple system frameworks (PDFKit, Vision, CoreText, ImageIO):
// no third-party code touches raw documents. Everything runs locally.
//
// Subcommands:
//   pdftext   <file.pdf>                     → JSON: per-page text layer
//   ocr       <file(.pdf|.png|.jpg|.heic)>   → JSON: per-page Vision OCR text + confidence
//   rasterize <file.pdf> <outdir> [dpi]      → page-NNN.png per page (for OCR bake-off)
//   makepdf   <in.txt> <out.pdf>             → text-layer PDF (fixture generation)
//   makescan  <in.txt> <out.png> <clean|medium|ugly> → synthetic "scanned" page
//
// Output is UTF-8 JSON on stdout. Errors go to stderr WITHOUT document
// content (paths only) and exit non-zero.

import Foundation
import CoreGraphics
import CoreText
import ImageIO
import PDFKit
import Vision
import UniformTypeIdentifiers

// ─── JSON output shapes ──────────────────────────────────────────────────────

struct PageOut: Codable {
    let page: Int
    let text: String
    let confidence: Double?
    let source: String
}

struct DocOut: Codable {
    let pages: [PageOut]
}

func emit(_ doc: DocOut) throws {
    let enc = JSONEncoder()
    enc.outputFormatting = [.sortedKeys]
    let data = try enc.encode(doc)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(("dockit: " + message + "\n").data(using: .utf8)!)
    exit(1)
}

// ─── Vision OCR ──────────────────────────────────────────────────────────────

func recognizeText(in image: CGImage) throws -> (text: String, confidence: Double?) {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["en-US"]
    // Pin the model revision so OCR output is reproducible across OS updates (A3).
    if VNRecognizeTextRequest.supportedRevisions.contains(VNRecognizeTextRequestRevision3) {
        request.revision = VNRecognizeTextRequestRevision3
    }

    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try handler.perform([request])

    let observations = request.results ?? []
    // Deterministic reading order: top-to-bottom (bucketed), then left-to-right.
    let sorted = observations.sorted { a, b in
        let ya = Int(((1.0 - a.boundingBox.midY) * 200).rounded())
        let yb = Int(((1.0 - b.boundingBox.midY) * 200).rounded())
        if ya != yb { return ya < yb }
        return a.boundingBox.minX < b.boundingBox.minX
    }

    var lines: [String] = []
    var confidences: [Double] = []
    for obs in sorted {
        guard let candidate = obs.topCandidates(1).first else { continue }
        lines.append(candidate.string)
        confidences.append(Double(candidate.confidence))
    }
    let mean = confidences.isEmpty ? nil : confidences.reduce(0, +) / Double(confidences.count)
    return (lines.joined(separator: "\n"), mean)
}

// ─── Image / PDF loading ─────────────────────────────────────────────────────

func loadImage(_ url: URL) -> CGImage? {
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func renderPDFPage(_ page: PDFPage, dpi: CGFloat) -> CGImage? {
    let box = page.bounds(for: .mediaBox)
    let scale = dpi / 72.0
    let w = Int((box.width * scale).rounded()), h = Int((box.height * scale).rounded())
    guard w > 0, h > 0,
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.saveGState()
    ctx.scaleBy(x: scale, y: scale)
    ctx.translateBy(x: -box.origin.x, y: -box.origin.y)
    page.draw(with: .mediaBox, to: ctx)
    ctx.restoreGState()
    return ctx.makeImage()
}

func writePNG(_ image: CGImage, to url: URL) throws {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fail("cannot create PNG destination at \(url.path)")
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { fail("failed writing PNG at \(url.path)") }
}

// ─── Subcommand: pdftext ─────────────────────────────────────────────────────

func cmdPdfText(_ path: String) throws {
    let url = URL(fileURLWithPath: path)
    guard let doc = PDFDocument(url: url) else { fail("cannot open PDF: \(path)") }
    var pages: [PageOut] = []
    for i in 0..<doc.pageCount {
        guard let page = doc.page(at: i) else { continue }
        let text = page.string ?? ""
        pages.append(PageOut(page: i + 1, text: text, confidence: nil, source: "text-layer"))
    }
    try emit(DocOut(pages: pages))
}

// ─── Subcommand: ocr ─────────────────────────────────────────────────────────

func cmdOcr(_ path: String) throws {
    let url = URL(fileURLWithPath: path)
    let ext = url.pathExtension.lowercased()
    var pages: [PageOut] = []

    if ext == "pdf" {
        guard let doc = PDFDocument(url: url) else { fail("cannot open PDF: \(path)") }
        for i in 0..<doc.pageCount {
            guard let page = doc.page(at: i), let img = renderPDFPage(page, dpi: 300) else {
                fail("cannot rasterize page \(i + 1) of \(path)")
            }
            let (text, conf) = try recognizeText(in: img)
            pages.append(PageOut(page: i + 1, text: text, confidence: conf, source: "vision-ocr"))
        }
    } else {
        guard let img = loadImage(url) else { fail("cannot read image: \(path)") }
        let (text, conf) = try recognizeText(in: img)
        pages.append(PageOut(page: 1, text: text, confidence: conf, source: "vision-ocr"))
    }
    try emit(DocOut(pages: pages))
}

// ─── Subcommand: rasterize ───────────────────────────────────────────────────

func cmdRasterize(_ path: String, _ outDir: String, _ dpi: CGFloat) throws {
    let url = URL(fileURLWithPath: path)
    guard let doc = PDFDocument(url: url) else { fail("cannot open PDF: \(path)") }
    try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
    var pages: [PageOut] = []
    for i in 0..<doc.pageCount {
        guard let page = doc.page(at: i), let img = renderPDFPage(page, dpi: dpi) else {
            fail("cannot rasterize page \(i + 1) of \(path)")
        }
        let out = URL(fileURLWithPath: outDir).appendingPathComponent(String(format: "page-%03d.png", i + 1))
        try writePNG(img, to: out)
        pages.append(PageOut(page: i + 1, text: out.path, confidence: nil, source: "rasterize"))
    }
    try emit(DocOut(pages: pages))
}

// ─── Fixture rendering (makepdf / makescan) ──────────────────────────────────

let letterSize = CGSize(width: 612, height: 792) // US Letter @ 72dpi
let pageMargin: CGFloat = 54

func attributed(_ text: String, size: CGFloat) -> NSAttributedString {
    let font = CTFontCreateWithName("Helvetica" as CFString, size, nil)
    return NSAttributedString(string: text, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1),
    ])
}

func cmdMakePdf(_ inPath: String, _ outPath: String) throws {
    let text = try String(contentsOfFile: inPath, encoding: .utf8)
    var mediaBox = CGRect(origin: .zero, size: letterSize)
    guard let ctx = CGContext(URL(fileURLWithPath: outPath) as CFURL, mediaBox: &mediaBox, nil) else {
        fail("cannot create PDF at \(outPath)")
    }
    let astr = attributed(text, size: 11)
    let framesetter = CTFramesetterCreateWithAttributedString(astr)
    var index = 0
    let textRect = CGRect(origin: .zero, size: letterSize).insetBy(dx: pageMargin, dy: pageMargin)
    var pageCount = 0
    while index < astr.length {
        ctx.beginPDFPage(nil)
        let path = CGPath(rect: textRect, transform: nil)
        let frame = CTFramesetterCreateFrame(framesetter, CFRangeMake(index, 0), path, nil)
        CTFrameDraw(frame, ctx)
        let visible = CTFrameGetVisibleStringRange(frame)
        ctx.endPDFPage()
        pageCount += 1
        if visible.length == 0 { break } // safety: nothing fit → avoid infinite loop
        index += visible.length
    }
    ctx.closePDF()
    try emit(DocOut(pages: [PageOut(page: pageCount, text: outPath, confidence: nil, source: "makepdf")]))
}

/// Deterministic LCG so degraded fixtures are reproducible (no arc4random).
struct LCG {
    var state: UInt64
    mutating func next() -> UInt64 {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        return state >> 33
    }
    mutating func double01() -> Double { Double(next() % 1_000_000) / 1_000_000.0 }
}

func cmdMakeScan(_ inPath: String, _ outPath: String, _ quality: String) throws {
    let text = try String(contentsOfFile: inPath, encoding: .utf8)

    // Render at 200 dpi onto a letter page.
    let scale: CGFloat = 200.0 / 72.0
    let w = Int(letterSize.width * scale), h = Int(letterSize.height * scale)
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { fail("cannot create bitmap") }

    // Paper tint: clean = white, ugly = slightly gray (worn paper).
    let paper: CGFloat = quality == "ugly" ? 0.88 : quality == "medium" ? 0.96 : 1.0
    ctx.setFillColor(CGColor(gray: paper, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    // Rotation (scanner skew).
    let angle: CGFloat = quality == "ugly" ? 1.8 * .pi / 180 : quality == "medium" ? 0.6 * .pi / 180 : 0
    ctx.saveGState()
    if angle != 0 {
        ctx.translateBy(x: CGFloat(w) / 2, y: CGFloat(h) / 2)
        ctx.rotate(by: angle)
        ctx.translateBy(x: -CGFloat(w) / 2, y: -CGFloat(h) / 2)
    }
    ctx.scaleBy(x: scale, y: scale)
    let astr = attributed(text, size: 11)
    let framesetter = CTFramesetterCreateWithAttributedString(astr)
    let textRect = CGRect(origin: .zero, size: letterSize).insetBy(dx: pageMargin, dy: pageMargin)
    let frame = CTFramesetterCreateFrame(framesetter, CFRangeMake(0, 0), CGPath(rect: textRect, transform: nil), nil)
    CTFrameDraw(frame, ctx)
    let visible = CTFrameGetVisibleStringRange(frame)
    if visible.length < astr.length {
        fail("makescan text does not fit one page (\(visible.length)/\(astr.length) chars) — shorten the fixture")
    }
    ctx.restoreGState()

    guard var image = ctx.makeImage() else { fail("render failed") }

    // Degradations for medium/ugly: downscale, deterministic noise, JPEG roundtrip.
    if quality != "clean" {
        let factor: CGFloat = quality == "ugly" ? 0.55 : 0.8
        let dw = Int(CGFloat(w) * factor), dh = Int(CGFloat(h) * factor)
        guard let small = CGContext(data: nil, width: dw, height: dh, bitsPerComponent: 8, bytesPerRow: 0,
                                    space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { fail("cannot downscale") }
        small.interpolationQuality = .low
        small.draw(image, in: CGRect(x: 0, y: 0, width: dw, height: dh))
        guard let downscaled = small.makeImage() else { fail("downscale failed") }
        image = downscaled

        if quality == "ugly" {
            // Salt-and-pepper noise over ~4% of pixels, deterministic seed.
            let noiseCtx = CGContext(data: nil, width: dw, height: dh, bitsPerComponent: 8, bytesPerRow: 0,
                                     space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            noiseCtx.draw(image, in: CGRect(x: 0, y: 0, width: dw, height: dh))
            var rng = LCG(state: 0x5EC0_11D5)
            let dots = (dw * dh) / 25
            for _ in 0..<dots {
                let x = Int(rng.next()) % dw
                let y = Int(rng.next()) % dh
                let dark = rng.double01() < 0.5
                noiseCtx.setFillColor(CGColor(gray: dark ? 0.15 : 0.98, alpha: 1))
                noiseCtx.fill(CGRect(x: x, y: y, width: 2, height: 2))
            }
            image = noiseCtx.makeImage()!
        }

        // JPEG re-encode (compression artifacts), then decode back.
        let q: Double = quality == "ugly" ? 0.35 : 0.7
        let jpegData = NSMutableData()
        let dest = CGImageDestinationCreateWithData(jpegData, UTType.jpeg.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary)
        CGImageDestinationFinalize(dest)
        let src = CGImageSourceCreateWithData(jpegData, nil)!
        image = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    }

    try writePNG(image, to: URL(fileURLWithPath: outPath))
    try emit(DocOut(pages: [PageOut(page: 1, text: outPath, confidence: nil, source: "makescan-" + quality)]))
}

// ─── Entry point ─────────────────────────────────────────────────────────────

let args = CommandLine.arguments
guard args.count >= 2 else {
    fail("usage: dockit <pdftext|ocr|rasterize|makepdf|makescan> ...")
}

do {
    switch args[1] {
    case "pdftext":
        guard args.count == 3 else { fail("usage: dockit pdftext <file.pdf>") }
        try cmdPdfText(args[2])
    case "ocr":
        guard args.count == 3 else { fail("usage: dockit ocr <file>") }
        try cmdOcr(args[2])
    case "rasterize":
        guard args.count >= 4 else { fail("usage: dockit rasterize <file.pdf> <outdir> [dpi]") }
        let dpi = args.count >= 5 ? CGFloat(Double(args[4]) ?? 300) : 300
        try cmdRasterize(args[2], args[3], dpi)
    case "makepdf":
        guard args.count == 4 else { fail("usage: dockit makepdf <in.txt> <out.pdf>") }
        try cmdMakePdf(args[2], args[3])
    case "makescan":
        guard args.count == 5 else { fail("usage: dockit makescan <in.txt> <out.png> <clean|medium|ugly>") }
        try cmdMakeScan(args[2], args[3], args[4])
    default:
        fail("unknown subcommand: \(args[1])")
    }
} catch {
    fail("error: \(error.localizedDescription)")
}
