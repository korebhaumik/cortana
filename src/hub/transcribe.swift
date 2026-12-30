import AVFAudio
import Foundation
import Speech

/// Prints what is said in a recording. Everything happens on this Mac, with the speech model of macOS.
@main struct Transcribe {
  static func main() async {
    do {
      guard CommandLine.arguments.count == 2 else { throw Problem("no recording was given") }
      print(try await transcribe(URL(fileURLWithPath: CommandLine.arguments[1])))
    } catch {
      let reason = (error as? Problem)?.reason ?? error.localizedDescription
      FileHandle.standardError.write(Data(reason.utf8))
      exit(1)
    }
  }

  static func transcribe(_ url: URL) async throws -> String {
    guard let file = try? AVAudioFile(forReading: url) else { throw Problem("macOS can't read this kind of recording") }
    guard SpeechTranscriber.isAvailable else { throw Problem("this Mac can't turn speech into text") }
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current) else {
      throw Problem("macOS can't transcribe this Mac's language (\(Locale.current.identifier))")
    }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    // macOS fetches the model for a language once, and shares it between apps.
    if await !SpeechTranscriber.installedLocales.contains(where: { $0.identifier == locale.identifier }),
      let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber])
    {
      try await request.downloadAndInstall()
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    async let text = transcriber.results.reduce(into: "") { $0 += String($1.text.characters) }
    if let end = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: end)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    return try await text
  }
}

struct Problem: Error {
  let reason: String
  init(_ reason: String) { self.reason = reason }
}
