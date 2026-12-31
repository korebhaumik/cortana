import AVFAudio
import Foundation
import Speech

/// Prints what is said in a recording. Everything happens on this Mac, with the speech models of macOS.
/// With names after the file, it also prints what the dictation model hears, after a separator. Only that
/// model listens for given names, but it leaves out punctuation.
@main struct Transcribe {
  static func main() async {
    do {
      guard CommandLine.arguments.count >= 2 else { throw Problem("no recording was given") }
      print(try await transcribe(URL(fileURLWithPath: CommandLine.arguments[1]), names: Array(CommandLine.arguments.dropFirst(2))))
    } catch {
      let reason = (error as? Problem)?.reason ?? error.localizedDescription
      FileHandle.standardError.write(Data(reason.utf8))
      exit(1)
    }
  }

  static func transcribe(_ url: URL, names: [String]) async throws -> String {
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
    let dictation = names.isEmpty ? nil : await dictation(for: locale)
    let analyzer = SpeechAnalyzer(modules: [transcriber] + (dictation.map { [$0] } ?? []))
    if dictation != nil {
      let context = AnalysisContext()
      context.contextualStrings = [.general: names]
      try? await analyzer.setContext(context)
    }
    async let text = transcriber.results.reduce(into: "") { $0 += String($1.text.characters) }
    async let hinted = dictation?.results.reduce(into: "") { $0 += String($1.text.characters) }
    if let end = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: end)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    let heard = try await text
    // Names are only an extra, so without them the rest still counts.
    guard let names = try? await hinted else { return heard }
    return "\(heard)\u{1E}\(names)"
  }

  /// Nothing if macOS doesn't have it for this language.
  static func dictation(for locale: Locale) async -> DictationTranscriber? {
    guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
    let dictation = DictationTranscriber(locale: locale, preset: .longDictation)
    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [dictation]) { try await request.downloadAndInstall() }
      return dictation
    } catch {
      return nil
    }
  }
}

struct Problem: Error {
  let reason: String
  init(_ reason: String) { self.reason = reason }
}
