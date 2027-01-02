// One JSON request per line on stdin, one JSON answer per line on stdout. Apple's on-device model, greedy, no network.
// Request: {"system": "...", "prompt": "...", "schema": <JSON schema>, "max": 400}
import Foundation
import FoundationModels

var counter = 0
func convert(_ s: [String: Any], _ name: String) -> DynamicGenerationSchema {
  counter += 1
  let id = name + "_" + String(counter)
  if let options = s["anyOf"] as? [[String: Any]] {
    return DynamicGenerationSchema(name: id, anyOf: options.map { convert($0, $0["title"] as? String ?? name) })
  }
  if let values = s["enum"] as? [String] { return DynamicGenerationSchema(name: id, anyOf: values) }
  switch (s["type"] as? [String])?.first(where: { $0 != "null" }) ?? s["type"] as? String {
  case "object":
    let required = Set(s["required"] as? [String] ?? [])
    let order = s["x-order"] as? [String] ?? (s["properties"] as? [String: Any] ?? [:]).keys.sorted()
    let all = s["properties"] as? [String: [String: Any]] ?? [:]
    return DynamicGenerationSchema(name: id, description: s["description"] as? String, properties: order.compactMap { key in
      all[key].map { .init(name: key, description: $0["description"] as? String, schema: convert($0, key), isOptional: !required.contains(key)) } })
  case "array":
    return DynamicGenerationSchema(arrayOf: convert(s["items"] as? [String: Any] ?? ["type": "string"], name),
      minimumElements: s["minItems"] as? Int, maximumElements: s["maxItems"] as? Int)
  case "integer":
    return DynamicGenerationSchema(type: Int.self)
  case "number": return DynamicGenerationSchema(type: Double.self)
  case "boolean": return DynamicGenerationSchema(type: Bool.self)
  default: return DynamicGenerationSchema(type: String.self)
  }
}
func emit(_ o: [String: Any]) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: o)); FileHandle.standardOutput.write(Data([10]))
}
@main struct Bridge { static func main() async {
  while let line = readLine(strippingNewline: true) {
    guard let r = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { emit(["error": "bad request"]); continue }
    let session = LanguageModelSession(model: .default, instructions: r["system"] as? String ?? "")
    let options = GenerationOptions(sampling: .greedy, temperature: 0, maximumResponseTokens: r["max"] as? Int ?? 400)
    let start = Date()
    do {
      var text: String
      if let s = r["schema"] as? [String: Any] {
        counter = 0
        let schema = try GenerationSchema(root: convert(s, "Root"), dependencies: [])
        text = try await session.respond(to: r["prompt"] as? String ?? "", schema: schema, options: options).content.jsonString
      } else { text = try await session.respond(to: r["prompt"] as? String ?? "", options: options).content }
      emit(["text": text, "ms": Int(Date().timeIntervalSince(start) * 1000)])
    } catch { emit(["error": String(describing: error).prefix(400).description, "ms": Int(Date().timeIntervalSince(start) * 1000)]) }
  }
} }
