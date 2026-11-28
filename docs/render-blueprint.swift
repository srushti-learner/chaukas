// Local documentation renderer: original PDF pages plus the Markdown addendum.
import AppKit
import CoreText
import CryptoKit
import PDFKit

enum RenderError: Error {
    case invalid(String)
}

func fail(_ message: String) throws -> Never {
    throw RenderError.invalid(message)
}

func drawLabel(_ text: String, x: CGFloat, y: CGFloat, size: CGFloat, in context: CGContext) {
    let attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedSystemFont(ofSize: size, weight: .regular),
        .foregroundColor: NSColor.black
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
    context.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, context)
}

do {
    guard CommandLine.arguments.count == 4 else {
        try fail("Usage: swift render-blueprint.swift source.pdf addendum.md output.pdf")
    }
    let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
    let markdownURL = URL(fileURLWithPath: CommandLine.arguments[2]).standardizedFileURL
    let outputURL = URL(fileURLWithPath: CommandLine.arguments[3]).standardizedFileURL
    guard outputURL.resolvingSymlinksInPath() != sourceURL.resolvingSymlinksInPath(),
          outputURL.resolvingSymlinksInPath() != markdownURL.resolvingSymlinksInPath() else {
        try fail("Output must not overwrite either source.")
    }
    let sourceBytes = try Data(contentsOf: sourceURL)
    let hash = SHA256.hash(data: sourceBytes).map { String(format: "%02x", $0) }.joined()
    guard hash == "4b4aec6f5cbeed62b6fb6424d33ad0eef255f91a46ea872e99867dd471ff8811",
          let original = PDFDocument(data: sourceBytes), original.pageCount == 40 else {
        try fail("Expected the authorised original 40-page blueprint with matching SHA-256.")
    }
    let markdown = try String(contentsOf: markdownURL, encoding: .utf8)
    guard !markdown.isEmpty else { try fail("Empty addendum.") }
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineSpacing = 2
    let attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedSystemFont(ofSize: 9, weight: .regular),
        .foregroundColor: NSColor.black,
        .paragraphStyle: paragraph
    ]
    let content = NSAttributedString(string: markdown, attributes: attributes)
    let framesetter = CTFramesetterCreateWithAttributedString(content)
    let renderedBytes = NSMutableData()
    guard let consumer = CGDataConsumer(data: renderedBytes as CFMutableData) else {
        try fail("Cannot create PDF consumer.")
    }
    var mediaBox = CGRect(x: 0, y: 0, width: 595, height: 842)
    guard let context = CGContext(consumer: consumer, mediaBox: &mediaBox, nil) else {
        try fail("Cannot create PDF context.")
    }
    let framePath = CGPath(rect: CGRect(x: 42, y: 52, width: 511, height: 730), transform: nil)
    var offset = 0
    var addendumPageCount = 0
    while offset < content.length {
        context.beginPDFPage(nil)
        context.textMatrix = .identity
        addendumPageCount += 1
        drawLabel("RAG HLD/LLD ADDENDUM - PLANNED / UNIMPLEMENTED", x: 42, y: 807, size: 10, in: context)
        let frame = CTFramesetterCreateFrame(framesetter, CFRange(location: offset, length: 0), framePath, nil)
        let visible = CTFrameGetVisibleStringRange(frame)
        guard visible.length > 0 else { try fail("Pagination made no progress.") }
        CTFrameDraw(frame, context)
        drawLabel("Addendum \(addendumPageCount) | Original blueprint pages 1-40 retained unchanged",
                  x: 42, y: 28, size: 8, in: context)
        context.endPDFPage()
        offset += visible.length
    }
    context.closePDF()
    guard let addendum = PDFDocument(data: renderedBytes as Data),
          addendum.pageCount == addendumPageCount else {
        try fail("Cannot read rendered addendum.")
    }
    let temporaryURL = FileManager.default.temporaryDirectory
        .appendingPathComponent("chaukas-addendum-\(UUID().uuidString).pdf")
    try (renderedBytes as Data).write(to: temporaryURL)
    defer {
        do { try FileManager.default.removeItem(at: temporaryURL) }
        catch { fputs("Could not remove temporary addendum: \(error)\n", stderr) }
    }
    // PDFKit serialisation changes original page precision and text extraction.
    let merge = Process()
    merge.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    merge.arguments = ["python3", "-c", """
    import sys
    from pypdf import PdfReader, PdfWriter
    writer = PdfWriter()
    for path in sys.argv[1:3]:
        writer.append(PdfReader(path))
    with open(sys.argv[3], "wb") as output:
        writer.write(output)
    """, sourceURL.path, temporaryURL.path, outputURL.path]
    try merge.run()
    merge.waitUntilExit()
    guard merge.terminationStatus == 0 else {
        try fail("Lossless merge failed; python3 with pypdf is required. No PDFKit fallback.")
    }
    guard let check = PDFDocument(url: outputURL),
          check.pageCount == 40 + addendumPageCount else {
        try fail("Revised PDF could not be written or verified.")
    }
    let finalSource = try Data(contentsOf: sourceURL)
    guard finalSource == sourceBytes else { try fail("Original source changed during rendering.") }
    print("Created \(outputURL.path): 40 original pages + \(addendumPageCount) addendum pages = \(check.pageCount).")
} catch {
    fputs("Blueprint rendering failed: \(error)\n", stderr)
    exit(1)
}
