import tempfile
import unittest
from pathlib import Path

import backend.server as server


class RepositoryScannerTest(unittest.TestCase):
    def test_scanner_is_deterministic_and_excludes_generated_directories(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            repository = root / "repository"
            conversation = root / "conversation"
            (repository / "src").mkdir(parents=True)
            (repository / "node_modules").mkdir()
            (repository / "dist").mkdir()
            (repository / "src" / "app.py").write_text(
                "SETTING = 3\n\nclass Runner:\n    def run(self):\n        value = 1\n        return value\n",
                encoding="utf-8",
            )
            (repository / "src" / "app.ts").write_text(
                "export class Service {\n  run(input: string) {\n    const local = input;\n  }\n}\nconst topLevel = 1;\n",
                encoding="utf-8",
            )
            (repository / "node_modules" / "dependency.js").write_text("const hidden = true;\n", encoding="utf-8")
            (repository / "dist" / "bundle.js").write_text("const compiled = true;\n", encoding="utf-8")

            server.initialize_conversation(conversation, "test", "Test")
            server.set_conversation_repository(conversation, str(repository))
            first = server.scan_repository_structure(conversation, "default")
            first_knowledge = server.read_profile_knowledge(conversation, "default")
            first_ids = {note["id"] for note in first_knowledge["notes"]}
            second = server.scan_repository_structure(conversation, "default")
            second_knowledge = server.read_profile_knowledge(conversation, "default")
            second_ids = {note["id"] for note in second_knowledge["notes"]}

            paths = {note.get("metadata", {}).get("relativePath") for note in second_knowledge["notes"]}
            symbol_names = {note.get("metadata", {}).get("name") for note in second_knowledge["notes"] if note.get("categoryId") == "codeStructure"}
            code_notes = [note for note in second_knowledge["notes"] if note.get("categoryId") == "codeStructure"]
            script = next(note for note in code_notes if note.get("metadata", {}).get("symbolKind") == "script" and note.get("metadata", {}).get("relativePath") == "src/app.py")
            runner = next(note for note in code_notes if note.get("metadata", {}).get("name") == "Runner")
            method = next(note for note in code_notes if note.get("metadata", {}).get("name") == "run" and note.get("metadata", {}).get("relativePath") == "src/app.py")
            local_value = next(note for note in code_notes if note.get("metadata", {}).get("name") == "value" and note.get("metadata", {}).get("relativePath") == "src/app.py")
            contains_pairs = {(connection["source"]["id"], connection["target"]["id"]) for connection in second_knowledge["connections"] if connection["relationId"] == "contains"}
            relation_ids = {connection["relationId"] for connection in second_knowledge["connections"]}

            self.assertEqual(first_ids, second_ids)
            self.assertEqual(first["statistics"], second["statistics"])
            self.assertIn("src/app.py", paths)
            self.assertNotIn("node_modules/dependency.js", paths)
            self.assertNotIn("dist/bundle.js", paths)
            self.assertTrue({"SETTING", "Runner", "run", "value"}.issubset(symbol_names))
            self.assertTrue({"contains", "defines"}.issubset(relation_ids))
            self.assertIn((script["id"], runner["id"]), contains_pairs)
            self.assertIn((runner["id"], method["id"]), contains_pairs)
            self.assertIn((method["id"], local_value["id"]), contains_pairs)
            self.assertEqual(local_value["metadata"]["scopeQualifiedName"], "Runner.run")
            ts_script = next(note for note in code_notes if note.get("metadata", {}).get("symbolKind") == "script" and note.get("metadata", {}).get("relativePath") == "src/app.ts")
            service = next(note for note in code_notes if note.get("metadata", {}).get("name") == "Service")
            ts_method = next(note for note in code_notes if note.get("metadata", {}).get("name") == "run" and note.get("metadata", {}).get("relativePath") == "src/app.ts")
            local = next(note for note in code_notes if note.get("metadata", {}).get("name") == "local")
            parameter = next(note for note in code_notes if note.get("metadata", {}).get("name") == "input")
            top_level = next(note for note in code_notes if note.get("metadata", {}).get("name") == "topLevel")
            self.assertIn((ts_script["id"], service["id"]), contains_pairs)
            self.assertIn((service["id"], ts_method["id"]), contains_pairs)
            self.assertIn((ts_method["id"], local["id"]), contains_pairs)
            self.assertIn((ts_method["id"], parameter["id"]), contains_pairs)
            self.assertIn((ts_script["id"], top_level["id"]), contains_pairs)


if __name__ == "__main__":
    unittest.main()
